//! `modler-mcp-diagnose` — local MCP helper/host capability diagnostic.
//!
//! NOT an MCP tool: it creates no `tools/list` entry and never reads or
//! modifies host configuration files. It launches one helper binary over
//! stdio, runs `initialize` + `tools/list`, and reports drift against this
//! crate's expected capabilities. See `modler_mcp::diagnose` for bounds
//! and the schema-fingerprint definition, and docs/desktop-mcp.md.
//!
//! Usage:
//!   modler-mcp-diagnose [--json] [--timeout-secs <n>]
//!                       [--expected-schema-dir <dir>]
//!                       [--catalog-profile <full|compact>]
//!                       [--host-tools <name,name,...>]
//!                       [--helper <path>] [--helper-arg <arg>]...
//!                       [helper-path]
//!
//! The helper may be given positionally or with `--helper`; extra helper
//! argv goes through repeatable `--helper-arg <arg>` or a trailing `--`
//! separator (everything after `--` is passed to the helper verbatim).
//!
//! `--expected-schema-dir` points at the checkout schema directory
//! (`scene-tools.schema.json` + `apply-edits.generated.json`). Omit it to
//! compare against the artifacts embedded at build time.
//!
//! `--host-tools` accepts a comma-separated list of tool names a host
//! reported (copy them from the host yourself; this tool never opens host
//! config). The comparison is reported in a separate section and never
//! changes the helper verdict or exit code.
//!
//! Exit codes:
//!   0  helper matches expected capabilities (schema match, no missing)
//!   1  drift detected (missing tools and/or apply_edits schema drift)
//!   2  diagnostic failure (spawn, handshake, timeout, oversized output)

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use modler_mcp::diagnose::{format_human, run_diagnostic, DiagnoseOptions, DEFAULT_TIMEOUT};
use modler_mcp::CatalogProfile;
use serde::Serialize;

const USAGE: &str = "\
usage: modler-mcp-diagnose [--json] [--timeout-secs <n>] [--expected-schema-dir <dir>]
                            [--catalog-profile <full|compact>]
                            [--host-tools <name,name,...>]
                            [--helper <path>] [--helper-arg <arg>]... [helper-path]
       modler-mcp-diagnose --scene-status
       modler-mcp-diagnose --help

exit codes: 0 = helper matches expected, 1 = drift, 2 = diagnostic failure";

#[derive(Debug, Default)]
struct Cli {
    json: bool,
    timeout_secs: Option<u64>,
    expected_schema_dir: Option<PathBuf>,
    catalog_profile: Option<String>,
    host_tools: Option<Vec<String>>,
    helper: Option<PathBuf>,
    helper_args: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FailureReport {
    ok: bool,
    helper: String,
    error_kind: String,
    error: String,
}

fn parse_args(args: &[String]) -> Result<Option<Cli>, String> {
    let mut cli = Cli::default();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let mut take_value = |name: &str| -> Result<String, String> {
            i += 1;
            args.get(i)
                .cloned()
                .ok_or_else(|| format!("{name} requires a value\n{USAGE}"))
        };
        match arg.as_str() {
            "--json" => cli.json = true,
            "--help" | "-h" => return Ok(None),
            "--" => {
                cli.helper_args.extend(args[i + 1..].iter().cloned());
                break;
            }
            "--timeout-secs" => {
                let value = take_value("--timeout-secs")?;
                cli.timeout_secs = Some(value.parse::<u64>().map_err(|_| {
                    format!("--timeout-secs must be a non-negative integer\n{USAGE}")
                })?);
            }
            "--expected-schema-dir" => {
                cli.expected_schema_dir = Some(PathBuf::from(take_value("--expected-schema-dir")?));
            }
            "--catalog-profile" => {
                let value = take_value("--catalog-profile")?;
                if CatalogProfile::parse(&value).is_none() {
                    return Err(format!(
                        "--catalog-profile must be full or compact, got {value}\n{USAGE}"
                    ));
                }
                cli.catalog_profile = Some(value);
            }
            "--host-tools" => {
                let value = take_value("--host-tools")?;
                cli.host_tools = Some(
                    value
                        .split(',')
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_owned)
                        .collect(),
                );
            }
            "--helper" => {
                cli.helper = Some(PathBuf::from(take_value("--helper")?));
            }
            "--helper-arg" => {
                cli.helper_args.push(take_value("--helper-arg")?);
            }
            other if other.starts_with("--") => {
                return Err(format!("unknown option {other}\n{USAGE}"));
            }
            positional => {
                if cli.helper.is_some() {
                    // Additional positionals are helper argv (command+args form).
                    cli.helper_args.push(positional.to_owned());
                } else {
                    cli.helper = Some(PathBuf::from(positional));
                }
            }
        }
        i += 1;
    }
    Ok(Some(cli))
}

/// Explicit probe only. A normal catalog diagnostic never opens a scene socket.
fn scene_status() -> ExitCode {
    use modler_mcp::{SceneTransport, SocketTransport};
    use modler_scene_ipc::codes;
    use serde_json::{json, Map, Value};
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    let transport = SocketTransport::from_env();
    let query = Map::from_iter([("kind".to_owned(), Value::from("summary"))]);
    let (state, next, exit) = match runtime.block_on(transport.inspect(Some(query))) {
        Ok(_) => ("connected", "Inspect the current project identity and revision before editing.", 0),
        Err(error) => match error.code.as_str() {
            codes::TIMEOUT => ("timeout", "Wait for the editor to respond, then inspect a fresh summary.", 1),
            codes::APPROVAL_REQUIRED => ("pending", "Check the Modler access panel for this attachment.", 1),
            codes::ACCESS_DENIED => ("denied", "Respect the disconnected session. Check the access panel.", 1),
            codes::SCENE_RESET | codes::PROJECT_REPLACED => ("changed", "Inspect a new summary and discard old IDs.", 1),
            codes::APP_UNAVAILABLE => ("unavailable", "Open Modler and check local IPC access.", 1),
            _ => ("unverified", "Check the editor access panel and helper version.", 1),
        },
    };
    println!("{}", json!({"state":state,"nextAction":next}));
    ExitCode::from(exit)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--scene-status"] { return scene_status(); }
    let cli = match parse_args(&args) {
        Ok(Some(cli)) => cli,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::from(0);
        }
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    let Some(helper) = cli.helper else {
        eprintln!("missing helper path\n{USAGE}");
        return ExitCode::from(2);
    };

    let show = cli.host_tools;
    let opts = DiagnoseOptions {
        timeout: cli
            .timeout_secs
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_TIMEOUT),
        host_tools: show,
        expected_schema_dir: cli.expected_schema_dir,
        catalog_profile: cli
            .catalog_profile
            .as_deref()
            .and_then(CatalogProfile::parse)
            .unwrap_or(modler_mcp::DEFAULT_CATALOG_PROFILE),
        helper_args: cli.helper_args,
        ..Default::default()
    };

    match run_diagnostic(&helper, &opts) {
        Ok(report) => {
            if cli.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).expect("report serializes")
                );
            } else {
                print!("{}", format_human(&report));
            }
            if report.matches_expected() {
                ExitCode::from(0)
            } else {
                ExitCode::from(1)
            }
        }
        Err(error) => {
            if cli.json {
                let failure = FailureReport {
                    ok: false,
                    helper: helper.display().to_string(),
                    error_kind: error.kind().to_owned(),
                    error: error.to_string(),
                };
                println!(
                    "{}",
                    serde_json::to_string_pretty(&failure).expect("failure serializes")
                );
            } else {
                eprintln!("diagnostic failed ({}): {error}", error.kind());
            }
            ExitCode::from(2)
        }
    }
}
