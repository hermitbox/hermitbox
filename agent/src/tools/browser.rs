// SPDX-License-Identifier: AGPL-3.0-only
//! Browser discovery exposes a token-protected CDP proxy, while screenshots use the official
//! Playwright client against private Chromium. Chromium's own sandbox is always required.
//! The proxy serves the engine the request named: Chromium by default; Lightpanda, which
//! renders no pixels, so a screenshot asked of it is refused here and in the proxy; or Kitesurf,
//! which renders on workerd and has no screencast.
use super::{
    command, state,
    types::{BrowserEngine, BrowserOpen, BrowserShot, ToolAccess},
};
use crate::{
    auth::Claims,
    context::{Agent, Failure},
};
use axum::http::StatusCode;
use serde_json::json;

async fn ready(agent: &Agent) -> Result<std::sync::Arc<state::State>, Failure> {
    if agent.processes.kernel_unsupported_tier() == Some("process")
        && let Some(tools) = crate::process_tools::configured()
    {
        tools.supported()?;
        let state = state::get(agent)?;
        tools.browser(state.directory.path()).await?;
        return Ok(state);
    }
    state::native(agent, "Browser automation")?;
    let state = state::get(agent)?;
    state::require(&state, "browser")?;
    state::ready(agent, super::defaults::BROWSER_PORT).await?;
    Ok(state)
}
/// Refuses an engine this sandbox can't serve, naming it and what would turn it on.
fn engine(agent: &Agent, requested: Option<BrowserEngine>) -> Result<BrowserEngine, Failure> {
    let engine = requested.unwrap_or_default();
    // Kitesurf has its own template, so that only a sandbox that asks for it pulls its bytes.
    let (variable, remedy) = match engine {
        BrowserEngine::Chromium => return Ok(engine),
        BrowserEngine::Lightpanda => (
            super::defaults::LIGHTPANDA_ENV,
            "recreate the browser template with `hermitbox template create browser` from a release that carries Lightpanda",
        ),
        BrowserEngine::Kitesurf => (
            super::defaults::KITESURF_ENV,
            "create the sandbox from the browser-kitesurf template (`hermitbox template create browser-kitesurf`)",
        ),
    };
    let name = engine.name();
    if let Some(tier) = agent.processes.kernel_unsupported_tier() {
        return Err(Failure(
            StatusCode::NOT_IMPLEMENTED,
            "unsupported",
            format!(
                "The {name} browser engine runs in the container tier's browser template, not on the {tier} tier{}; create the sandbox from the browser template on a container host",
                if tier == "process" {
                    ", whose tool bundle carries Chromium alone"
                } else {
                    ""
                }
            ),
        ));
    }
    let executable = crate::process_environment::var(variable).ok();
    if !executable.is_some_and(|path| std::path::Path::new(&path).is_file()) {
        return Err(state::failure(
            "unsupported",
            &format!("This browser template has no {name} engine; {remedy}"),
        ));
    }
    Ok(engine)
}
/// Lightpanda keeps no pixels: its screenshot, PDF and screencast are refused by name.
pub(crate) fn pixels(engine: BrowserEngine) -> Result<(), Failure> {
    if engine == BrowserEngine::Lightpanda {
        return Err(Failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "unsupported",
            "The lightpanda browser engine renders no pixels, so it takes no screenshot, PDF or screencast; use the chromium engine".into(),
        ));
    }
    Ok(())
}
pub(crate) async fn open(
    agent: &Agent,
    claims: &Claims,
    body: BrowserOpen,
) -> Result<ToolAccess, Failure> {
    let engine = engine(agent, body.engine)?;
    let state = ready(agent).await?;
    let _lock = state.access.lock().await;
    let token = state::nonce()?;
    let expires_at = state::expiry(claims)?;
    let url = agent
        .ports
        .expose(super::defaults::BROWSER_PORT, claims.max_ports)
        .await?
        .url;
    state::write(
        &state,
        "browser-access.json",
        &json!({"token":token,"expiresAt":expires_at,"url":url,"engine":engine}),
    )?;
    Ok(ToolAccess {
        url: format!("{url}/?token={token}"),
        expires_at,
        engine: Some(engine),
    })
}
pub(crate) async fn screenshot(
    agent: &Agent,
    claims: &Claims,
    body: BrowserShot,
) -> Result<Vec<u8>, Failure> {
    pixels(body.engine.unwrap_or_default())?;
    let engine = engine(agent, body.engine)?;
    let state = ready(agent).await?;
    let url = reqwest::Url::parse(&body.url)
        .map_err(|_| state::failure("invalid_request", "Browser URL must use HTTP or HTTPS"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(state::failure(
            "invalid_request",
            "Browser URL must use HTTP or HTTPS without credentials",
        ));
    }
    if agent.processes.kernel_unsupported_tier() == Some("process")
        && let Some(browser) =
            crate::process_tools::configured().and_then(|tools| tools.active_browser())
    {
        return browser.screenshot(&body.url).await;
    }
    let path = state
        .directory
        .path()
        .join(format!("browser-{}.png", uuid::Uuid::new_v4()));
    let result = command::run(
        agent,
        claims,
        vec![
            "node".into(),
            "/opt/hermitbox/browser/screenshot.cjs".into(),
            body.url,
            path.to_string_lossy().into_owned(),
            engine.name().into(),
        ],
        None,
    )
    .await;
    if let Err(error) = result {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(error);
    }
    command::image(&path).await
}
