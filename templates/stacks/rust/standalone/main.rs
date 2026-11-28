// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: Apache-2.0
use std::{env, error::Error};
use tiny_http::{Header, Method, Response, Server};

fn route(method: &Method, url: &str) -> (u16, &'static str) {
    if method == &Method::Get && url.split('?').next() == Some("/") {
        (200, r#"{"message":"Ready to edit"}"#)
    } else {
        (404, r#"{"message":"Missing route"}"#)
    }
}

fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let port = env::var("PORT").unwrap_or_else(|_| "3000".into()).parse::<u16>()?;
    let server = Server::http(("127.0.0.1", port))?;
    let json = Header::from_bytes("Content-Type", "application/json").unwrap();
    for request in server.incoming_requests() {
        let (status, body) = route(request.method(), request.url());
        let response = Response::from_string(body).with_status_code(status).with_header(json.clone());
        if let Err(error) = request.respond(response) {
            eprintln!("Failed to send response: {error}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_the_root_and_reports_missing_routes() {
        assert_eq!(route(&Method::Get, "/").0, 200);
        assert_eq!(route(&Method::Get, "/other").0, 404);
        assert_eq!(route(&Method::Post, "/").0, 404);
    }
}
