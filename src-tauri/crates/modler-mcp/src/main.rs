use std::sync::Arc;

use modler_mcp::{
    CatalogProfile, FixtureTransport, SceneServer, SceneTransport, SocketTransport,
    DEFAULT_CATALOG_PROFILE, SERVER_NAME,
};

/// Resolve the catalog profile from `--profile <full|compact>` (or
/// `--profile=<...>`), else `MODLER_MCP_PROFILE`, else `full`.
///
/// The flag wins over the environment. Invalid values fail closed before any
/// MCP frame is written, so stdout remains protocol-only.
fn selected_profile_from(
    args: &[String],
    env_profile: Option<&str>,
) -> Result<CatalogProfile, String> {
    let mut flag: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--profile" {
            let value = args.get(index + 1).ok_or_else(|| {
                "--profile requires a value: full or compact".to_owned()
            })?;
            if flag.replace(value.clone()).is_some() {
                return Err("--profile may be supplied only once".to_owned());
            }
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--profile=") {
            if flag.replace(value.to_owned()).is_some() {
                return Err("--profile may be supplied only once".to_owned());
            }
            index += 1;
            continue;
        }
        return Err(format!("unknown argument: {arg}"));
    }
    let raw = match flag.as_deref() {
        Some(value) => value,
        None => match env_profile {
            Some(value) if !value.trim().is_empty() => value.trim(),
            _ => return Ok(DEFAULT_CATALOG_PROFILE),
        },
    };
    CatalogProfile::parse(raw).ok_or_else(|| {
        format!("unknown catalog profile \"{raw}\"; expected full or compact")
    })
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
    let profile = match selected_profile_from(&args, env_profile.as_deref()) {
        Ok(profile) => profile,
        Err(message) => {
            eprintln!("modler-mcp: {message}");
            std::process::exit(2);
        }
    };
    eprintln!(
        "modler-mcp {} ({SERVER_NAME}, catalog {}) starting",
        env!("CARGO_PKG_VERSION"),
        profile.as_str()
    );

    let transport: Arc<dyn SceneTransport> = match std::env::var("MODLER_MCP_FIXTURE_TRANSPORT") {
        Ok(path) => Arc::new(FixtureTransport::from_file(path)?),
        Err(_) => Arc::new(SocketTransport::from_env()),
    };

    let server = SceneServer::with_profile(transport, profile);
    let (stdin, stdout) = rmcp::transport::io::stdio();
    let service = rmcp::service::serve_server(server, (stdin, stdout)).await?;
    service.waiting().await?;

    eprintln!("modler-mcp stopped");
    Ok(())
}
