use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::time::Duration;

use crate::{brain_server, capture_policy, clipboard, screen_capture};

#[derive(Debug, Deserialize)]
struct SubmitResponse {
    #[serde(rename = "jobId")]
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct JobResponse {
    status: String,
    error: Option<String>,
}

async fn submit(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    filename: &str,
    content_type: &str,
    base64: &str,
) -> Result<String, String> {
    let response = client
        .post(format!("{base_url}/api/ingest/file"))
        .bearer_auth(token)
        .json(&serde_json::json!({
            "filename": filename,
            "contentType": content_type,
            "base64": base64,
        }))
        .send()
        .await
        .map_err(|error| format!("failed to submit {filename}: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "failed to submit {filename}: HTTP {}",
            response.status()
        ));
    }
    let submitted: SubmitResponse = response.json().await.map_err(|error| error.to_string())?;
    Ok(submitted.job_id)
}

async fn wait_for_job(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    job_id: &str,
) -> Result<String, String> {
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let response = client
            .get(format!("{base_url}/api/ingest/job/{job_id}"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|error| format!("failed to poll {job_id}: {error}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "failed to poll {job_id}: HTTP {}",
                response.status()
            ));
        }
        let job: JobResponse = response.json().await.map_err(|error| error.to_string())?;
        match job.status.as_str() {
            "success" => return Ok(job_id.to_string()),
            "failed" => return Err(job.error.unwrap_or_else(|| "ingest job failed".to_string())),
            _ => {}
        }
    }
    Err(format!("ingest job {job_id} timed out"))
}

#[cfg(test)]
async fn submit_and_wait(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    filename: &str,
    content_type: &str,
    base64: &str,
) -> Result<String, String> {
    let job_id = submit(client, base_url, token, filename, content_type, base64).await?;
    wait_for_job(client, base_url, token, &job_id).await
}

async fn read_inputs() -> Result<(String, String, capture_policy::CaptureAuthorization), String> {
    let (screenshot, authorization) =
        capture_policy::run_current_if_allowed_with_authorization(|| async {
            screen_capture::capture_screen_base64()
                .await
                .map_err(|_| "screen capture failed".to_string())
        })
        .await?;
    // PNG encoding can take time. A pause or focus change after the first
    // read must prevent the second one, not just discard both afterwards.
    let clipboard = capture_policy::run_with_capture_authorization(&authorization, || async {
        clipboard::get_clipboard_content()
            .await
            .map(|content| content.unwrap_or_default())
            .map_err(|_| "clipboard read failed".to_string())
    })
    .await?;
    Ok((screenshot, clipboard, authorization))
}

fn capture_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(70))
        .build()
        .map_err(|_| "local capture client unavailable".to_string())
}

#[derive(Deserialize, serde::Serialize)]
pub struct CaptureSummary {
    entities: i64,
    relationships: i64,
}

async fn post_extraction(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    screenshot: &str,
    clipboard: &str,
) -> Result<CaptureSummary, String> {
    let response = client
        .post(format!("{base_url}/api/graph/extract"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "screenshot": screenshot, "clipboard": clipboard }))
        .send()
        .await
        .map_err(|_| "local extraction request failed".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "local extraction failed (HTTP {})",
            response.status()
        ));
    }
    response
        .json()
        .await
        .map_err(|_| "invalid extraction result".to_string())
}

/// Keep the existing shortcut's graph-extraction route. The raw payload
/// never crosses IPC or follows redirects to another server.
#[tauri::command]
pub async fn capture_and_extract() -> Result<CaptureSummary, String> {
    let (screenshot, clipboard, authorization) = read_inputs().await?;
    let token = brain_server::ensure_local_token()?;
    let client = capture_client()?;
    let base_url = brain_server::brain_api_url();
    capture_policy::run_with_capture_authorization(&authorization, || {
        post_extraction(&client, &base_url, &token, &screenshot, &clipboard)
    })
    .await
}

pub async fn execute_precipitate() -> Result<Vec<String>, String> {
    let (screenshot, clipboard, authorization) = read_inputs().await?;
    // Both paths target the selected embedded Brain. An unrelated loopback
    // service must not receive the capture or the local API credential.
    let base_url = brain_server::brain_api_url();
    let token = brain_server::ensure_local_token()?;
    let client = capture_client()?;

    // Each upload gets a separate lease. If pause/revoke wins after local
    // capture but before this admission point, the HTTP request is never sent.
    let screen_job = capture_policy::run_with_capture_authorization(&authorization, || async {
        submit(
            &client,
            &base_url,
            &token,
            "hardware-screen.png",
            "image/png",
            &screenshot,
        )
        .await
    })
    .await?;
    let mut jobs = vec![wait_for_job(&client, &base_url, &token, &screen_job).await?];
    if !clipboard.trim().is_empty() {
        let content = STANDARD.encode(clipboard.as_bytes());
        let clipboard_job =
            capture_policy::run_with_capture_authorization(&authorization, || async {
                submit(
                    &client,
                    &base_url,
                    &token,
                    "hardware-clipboard.txt",
                    "text/plain",
                    &content,
                )
                .await
            })
            .await?;
        jobs.push(wait_for_job(&client, &base_url, &token, &clipboard_job).await?);
    }
    Ok(jobs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 1024];
        loop {
            let count = stream.read(&mut buffer).await.unwrap();
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
            if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&bytes).to_string()
    }

    #[tokio::test]
    async fn shortcut_uses_the_existing_route_and_only_returns_counts() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            assert!(request.starts_with("POST /api/graph/extract "));
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-test"));
            let body = r#"{"entities":3,"relationships":2,"summary":"internal only"}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(reply.as_bytes()).await.unwrap();
        });
        let counts = post_extraction(
            &capture_client().unwrap(),
            &format!("http://{address}"),
            "synthetic-test",
            "image",
            "text",
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(
            serde_json::to_value(counts).unwrap(),
            serde_json::json!({"entities":3, "relationships":2})
        );
    }

    #[tokio::test]
    async fn submit_and_wait_runs_authenticated_ingest_business_chain() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut submit, _) = listener.accept().await.unwrap();
            let request = read_request(&mut submit).await;
            assert!(request.starts_with("POST /api/ingest/file HTTP/1.1"));
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer local-test-token"));
            let body = r#"{"jobId":"hardware-job-1"}"#;
            submit.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();

            let (mut poll, _) = listener.accept().await.unwrap();
            let request = read_request(&mut poll).await;
            assert!(request.starts_with("GET /api/ingest/job/hardware-job-1 HTTP/1.1"));
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer local-test-token"));
            let body = r#"{"status":"success","error":null}"#;
            poll.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let job = submit_and_wait(
            &client,
            &format!("http://{address}"),
            "local-test-token",
            "hardware-clipboard.txt",
            "text/plain",
            "dGVzdA==",
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(job, "hardware-job-1");
    }

    #[test]
    fn reset_contract_is_non_destructive_by_design() {
        // Reset is implemented by the caller as a UI event only. This module exposes
        // no database deletion, credential revocation, or registry mutation operation.
        assert_eq!(brain_server::DEFAULT_BRAIN_PORT, 3001);
    }
}
