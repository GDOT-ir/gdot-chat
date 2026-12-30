use std::path::Path;
use axum::Router;
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder;
use tower::Service;
use tracing::warn;

/// Serve an Axum router over a Unix domain socket (used inside the locked-down network_mode:none container).
pub async fn serve_unix(path: &Path, app: Router) -> Result<(), Box<dyn std::error::Error>> {
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    loop {
        let (stream, _) = listener.accept().await?;
        let tower_service = app.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let hyper_service = hyper::service::service_fn(move |req: hyper::Request<Incoming>| {
                let mut svc = tower_service.clone();
                async move { svc.call(req).await }
            });
            if let Err(err) = Builder::new(TokioExecutor::new()).serve_connection(io, hyper_service).await {
                warn!(error = %err, "unix socket connection error");
            }
        });
    }
}
