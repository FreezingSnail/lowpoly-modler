use std::sync::Arc;

use modler_mcp::{DetachedTransport, FixtureTransport, SceneServer, SceneTransport, SERVER_NAME};

/// Run the stdio MCP server.
///
/// stdout is reserved for MCP frames. Diagnostics go to stderr only. Until
/// `lowpoly-modler-300.2` supplies the Unix-socket transport, an unset
/// `MODLER_MCP_FIXTURE_TRANSPORT` runs the detached transport, while integration
/// tests point that variable at a checked-in fixture.
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    eprintln!(
        "modler-mcp {} ({SERVER_NAME}) starting",
        env!("CARGO_PKG_VERSION")
    );

    let transport: Arc<dyn SceneTransport> = match std::env::var("MODLER_MCP_FIXTURE_TRANSPORT") {
        Ok(path) => Arc::new(FixtureTransport::from_file(path)?),
        Err(_) => Arc::new(DetachedTransport),
    };

    let server = SceneServer::new(transport);
    let (stdin, stdout) = rmcp::transport::io::stdio();
    let service = rmcp::service::serve_server(server, (stdin, stdout)).await?;
    service.waiting().await?;

    eprintln!("modler-mcp stopped");
    Ok(())
}
