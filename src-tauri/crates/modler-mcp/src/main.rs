use std::path::PathBuf;
use std::sync::Arc;

use modler_mcp::specialist::{SpecialistHost, SPECIALIST_CONFIG_ENV};
use modler_mcp::{
    CatalogProfile, FixtureTransport, SceneServer, SceneTransport, SocketTransport,
    DEFAULT_CATALOG_PROFILE, SERVER_NAME,
};

/// One startup selection resolved before any MCP frame is written.
struct StartupSelection {
    profile: CatalogProfile,
    specialist_config: Option<PathBuf>,
}

/// Resolve the catalog profile from `--profile <full|compact>` (or
/// `--profile=<...>`), else `MODLER_MCP_PROFILE`, else `compact`.
///
/// The flag wins over the environment. An optional trusted host configuration
/// path comes from `--specialist-config <path>` (or `--specialist-config=<...>`),
/// else `MODLER_SPECIALIST_CONFIG`. Invalid values fail closed before any MCP
/// frame is written, so stdout remains protocol-only.
fn selected_startup_from(
    args: &[String],
    env_profile: Option<&str>,
    env_specialist_config: Option<&str>,
) -> Result<StartupSelection, String> {
    let mut profile_flag: Option<String> = None;
    let mut specialist_flag: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--profile" {
            let value = args.get(index + 1).ok_or_else(|| {
                "--profile requires a value: full or compact".to_owned()
            })?;
            if profile_flag.replace(value.clone()).is_some() {
                return Err("--profile may be supplied only once".to_owned());
            }
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--profile=") {
            if profile_flag.replace(value.to_owned()).is_some() {
                return Err("--profile may be supplied only once".to_owned());
            }
            index += 1;
            continue;
        }
        if arg == "--specialist-config" {
            let value = args.get(index + 1).ok_or_else(|| {
                "--specialist-config requires a configuration file path".to_owned()
            })?;
            if specialist_flag.replace(value.clone()).is_some() {
                return Err("--specialist-config may be supplied only once".to_owned());
            }
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--specialist-config=") {
            if specialist_flag.replace(value.to_owned()).is_some() {
                return Err("--specialist-config may be supplied only once".to_owned());
            }
            index += 1;
            continue;
        }
        return Err(format!("unknown argument: {arg}"));
    }
    let specialist_config =
        specialist_path(specialist_flag.as_deref(), env_specialist_config);
    let raw = match profile_flag.as_deref() {
        Some(value) => value,
        None => match env_profile {
            Some(value) if !value.trim().is_empty() => value.trim(),
            _ => {
                return Ok(StartupSelection {
                    profile: DEFAULT_CATALOG_PROFILE,
                    specialist_config,
                })
            }
        },
    };
    let profile = CatalogProfile::parse(raw).ok_or_else(|| {
        format!("unknown catalog profile \"{raw}\"; expected full or compact")
    })?;
    Ok(StartupSelection {
        profile,
        specialist_config,
    })
}

fn specialist_path(flag: Option<&str>, env_value: Option<&str>) -> Option<PathBuf> {
    match flag {
        Some(value) => Some(PathBuf::from(value)),
        None => match env_value {
            Some(value) if !value.trim().is_empty() => {
                Some(PathBuf::from(value.trim()))
            }
            _ => None,
        },
    }
}

/// Run the stdio MCP server.
///
/// stdout is reserved for MCP frames. Diagnostics go to stderr only. An
/// explicit fixture transport remains available to the checked-in .1 stdio
/// tests; production uses the shared user-private desktop socket.
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env_profile = std::env::var("MODLER_MCP_PROFILE").ok();
    let env_specialist = std::env::var(SPECIALIST_CONFIG_ENV).ok();
    let selection =
        match selected_startup_from(&args, env_profile.as_deref(), env_specialist.as_deref()) {
            Ok(selection) => selection,
            Err(message) => {
                eprintln!("modler-mcp: {message}");
                std::process::exit(2);
            }
        };
    let profile = selection.profile;
    eprintln!(
        "modler-mcp {} ({SERVER_NAME}, catalog {}) starting",
        env!("CARGO_PKG_VERSION"),
        profile.as_str()
    );

    let specialist_host = match selection.specialist_config {
        Some(path) => match SpecialistHost::from_file(&path) {
            Ok(host) => Some(Arc::new(host)),
            Err(error) => {
                eprintln!("modler-mcp: invalid specialist host configuration ({})", error.code);
                std::process::exit(2);
            }
        },
        None => None,
    };

    let delegation = specialist_host
        .as_ref()
        .and_then(|host| host.delegation_identity());
    let transport: Arc<dyn SceneTransport> = match std::env::var("MODLER_MCP_FIXTURE_TRANSPORT") {
        Ok(path) => Arc::new(FixtureTransport::from_file(path)?),
        Err(_) => Arc::new(SocketTransport::from_env().with_delegation(delegation)),
    };

    let mut server = SceneServer::with_profile(transport, profile);
    if let Some(host) = specialist_host {
        server = server.with_specialist(host);
    }
    let (stdin, stdout) = rmcp::transport::io::stdio();
    let service = rmcp::service::serve_server(server, (stdin, stdout)).await?;
    service.waiting().await?;

    eprintln!("modler-mcp stopped");
    Ok(())
}
