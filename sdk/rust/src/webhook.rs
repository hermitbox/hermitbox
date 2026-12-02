// SPDX-License-Identifier: Apache-2.0
//! Webhook registration handle holding the creation-only signing secret; collection reads omit it.

use http::Method;
use serde::Deserialize;
use serde_json::Value;

use crate::error::Result;
use crate::generated::operations::Webhook as WebhookView;
use crate::transport::{Transport, encode_segment};

/// Handle to a registered lifecycle webhook. Omits the signing secret from `Debug`.
#[derive(Clone)]
pub struct Webhook {
    api: Transport,
    view: WebhookView,
    secret: String,
}

impl std::fmt::Debug for Webhook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Webhook")
            .field("view", &self.view)
            .field("secret", &"[redacted]")
            .finish()
    }
}

impl Webhook {
    pub(crate) fn new(api: Transport, view: WebhookView, secret: String) -> Self {
        Self { api, view, secret }
    }

    pub fn id(&self) -> &str {
        &self.view.id
    }

    pub fn view(&self) -> &WebhookView {
        &self.view
    }

    /// Creation-only HMAC signing secret returned once when registering the webhook.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// Delete this webhook registration and return whether it existed.
    pub async fn delete(&self) -> Result<bool> {
        #[derive(Deserialize)]
        struct Deleted {
            existed: bool,
        }
        let response: Deleted = self
            .api
            .request(
                &format!("/v1/webhooks/{}", encode_segment(&self.view.id)),
                Method::DELETE,
                None,
                None,
            )
            .await?;
        Ok(response.existed)
    }

    /// Inspect exhausted webhook deliveries for this registration.
    pub async fn deadletters(&self) -> Result<Vec<Value>> {
        #[derive(Deserialize)]
        struct Deadletters {
            deliveries: Vec<Value>,
        }
        let response: Deadletters = self
            .api
            .request(
                &format!("/v1/webhooks/{}/deadletters", encode_segment(&self.view.id)),
                Method::GET,
                None,
                None,
            )
            .await?;
        Ok(response.deliveries)
    }
}
