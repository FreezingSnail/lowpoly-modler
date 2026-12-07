use std::sync::Arc;

use modler_mcp::{FixtureTransport, SceneServer, SceneTransport, SocketTransport, SERVER_NAME};

/// Run the stdio MCP server.
///
/// stdout is reserved for MCP frames. Diagnostics go to stderr only. An
/// explicit fixture transport remains available to the checked-in .1 stdio
/// tests; production uses the shared user-private desktop socket.
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    eprintln!(
        "modler-mcp {} ({SERVER_NAME}) starting",
        env!("CARGO_PKG_VERSION")
    );

    let transport: Arc<dyn SceneTransport> = match std::env::var("MODLER_MCP_FIXTURE_TRANSPORT") {
        Ok(path) => Arc::new(FixtureTransport::from_file(path)?),
        Err(_) => Arc::new(SocketTransport::from_env()),
    };

    let server = SceneServer::new(transport);
    let (stdin, stdout) = rmcp::transport::io::stdio();
    let service = rmcp::service::serve_server(server, (stdin, stdout)).await?;
    service.waiting().await?;

    eprintln!("modler-mcp stopped");
    Ok(())
}
