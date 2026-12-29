//! Real-binary stdio transport tests for `pixel-ai --stdio`.
//!
//! Spawns the compiled binary with `--stdio`, writes newline-delimited
//! JSON-RPC to stdin and reads single-line JSON responses from stdout.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

struct StdioServer {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Drop for StdioServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl StdioServer {
    fn start(extra_args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_pixel-ai"))
            .arg("--stdio")
            .args(extra_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn pixel-ai --stdio");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = BufReader::new(child.stdout.take().expect("piped stdout"));
        StdioServer {
            child,
            stdin: Some(stdin),
            stdout,
        }
    }

    fn send(&mut self, message: &Value) {
        self.send_line(&message.to_string());
    }

    fn send_line(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        writeln!(stdin, "{line}").expect("write request");
        stdin.flush().expect("flush request");
    }

    fn recv(&mut self) -> Value {
        let mut line = String::new();
        let read = self.stdout.read_line(&mut line).expect("read response");
        assert!(read > 0, "stdio server closed stdout unexpectedly");
        serde_json::from_str(line.trim()).unwrap_or_else(|error| {
            panic!("stdout line is not JSON ({error}): {line}");
        })
    }

    fn request(&mut self, id: u64, method: &str, params: Value) -> Value {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }));
        self.recv()
    }

    fn call_tool(&mut self, id: u64, name: &str, arguments: Value) -> (bool, Value) {
        let body = self.request(
            id,
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        );
        assert!(body.get("error").is_none(), "unexpected RPC error: {body}");
        let result = &body["result"];
        let is_error = result["isError"].as_bool().expect("isError bool");
        let text = result["content"]
            .as_array()
            .expect("content array")
            .iter()
            .find(|item| item["type"] == "text")
            .and_then(|item| item["text"].as_str())
            .expect("text content");
        let payload: Value = serde_json::from_str(text).expect("tool text JSON");
        (is_error, payload)
    }

    fn wait_exit(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.child.try_wait().expect("try_wait").is_some() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

fn initialize(server: &mut StdioServer) -> Value {
    let response = server.request(
        1,
        "initialize",
        json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "stdio-test", "version": "0" }
        }),
    );
    assert!(
        response.get("error").is_none(),
        "initialize failed: {response}"
    );
    response["result"].clone()
}

#[test]
fn stdio_initialize_list_tools_calls_and_confirmation() {
    let mut server = StdioServer::start(&[]);
    let initialized = initialize(&mut server);
    assert_eq!(initialized["protocolVersion"], "2025-06-18");
    assert_eq!(initialized["capabilities"]["tools"]["listChanged"], false);
    assert_eq!(initialized["serverInfo"]["name"], "pixel-ai");

    // A notification never produces a response: the next line is the ping.
    server.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    let pong = server.request(2, "ping", json!({}));
    assert_eq!(pong["id"], 2);
    assert_eq!(pong["result"], json!({}));

    let listed = server.request(3, "tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), 26);
    assert!(tools.iter().any(|tool| tool["name"] == "cel.stroke"));

    let unknown = server.request(
        4,
        "tools/call",
        json!({ "name": "document.nope", "arguments": {} }),
    );
    assert_eq!(unknown["error"]["code"], -32602);

    let (is_error, created) = server.call_tool(
        5,
        "document.create",
        json!({ "width": 8, "height": 8, "name": "stdio-first" }),
    );
    assert!(!is_error, "create failed: {created}");
    assert_eq!(created["document"]["name"], "stdio-first");

    let (is_error, inspected) = server.call_tool(6, "document.inspect", json!({}));
    assert!(!is_error);
    assert_eq!(inspected["revision"], 1);
    assert_eq!(inspected["document"]["canvas"]["width"], 8);

    let (is_error, qa) = server.call_tool(7, "document.qa", json!({ "detail": "summary" }));
    assert!(!is_error, "qa failed: {qa}");
    assert_eq!(qa["path"], "mcp://session");

    let (is_error, painted) = server.call_tool(
        8,
        "cel.paint_pixels",
        json!({
            "layer": "L1", "frame": "F0", "points": [[0, 0]],
            "color": { "r": 1, "g": 2, "b": 3, "a": 255 }
        }),
    );
    assert!(!is_error, "paint failed: {painted}");

    // Replacing the dirty document still needs the second confirmation.
    let create_args = json!({ "width": 10, "height": 10, "name": "stdio-second" });
    let (is_error, required) = server.call_tool(9, "document.create", create_args.clone());
    assert!(is_error);
    assert_eq!(required["error"]["code"], "confirmation_required");
    let token = required["error"]["confirmationToken"]
        .as_str()
        .expect("confirmationToken")
        .to_string();
    let mut confirmed = create_args;
    confirmed["confirm"] = json!(token);
    let (is_error, replaced) = server.call_tool(10, "document.create", confirmed);
    assert!(!is_error, "confirmed create failed: {replaced}");
    assert_eq!(replaced["document"]["name"], "stdio-second");
}

#[test]
fn stdio_protocol_errors_and_stdout_stays_pure_json() {
    let mut server = StdioServer::start(&[]);
    initialize(&mut server);

    server.send_line("{not json");
    let parse_error = server.recv();
    assert_eq!(parse_error["error"]["code"], -32700);
    assert_eq!(parse_error["id"], Value::Null);

    server.send(&json!({ "jsonrpc": "1.0", "id": 2, "method": "ping" }));
    let bad_version = server.recv();
    assert_eq!(bad_version["error"]["code"], -32600);
    assert_eq!(bad_version["id"], 2);

    let unknown_method = server.request(3, "resources/list", json!({}));
    assert_eq!(unknown_method["error"]["code"], -32601);

    // Blank lines are ignored and the server keeps answering in order.
    server.send_line("");
    server.send_line("   ");
    let pong = server.request(4, "ping", json!({}));
    assert_eq!(pong["id"], 4);
    assert_eq!(pong["result"], json!({}));

    // Oversized lines are rejected without killing the stream.
    let mut limited = StdioServer::start(&["--max-body", "256"]);
    initialize(&mut limited);
    limited.send_line(&format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"ping\",\"params\":{{\"pad\":\"{}\"}}}}",
        "x".repeat(300)
    ));
    let too_large = limited.recv();
    assert_eq!(too_large["error"]["code"], -32005);
    let pong = limited.request(6, "ping", json!({}));
    assert_eq!(pong["id"], 6);
}

#[test]
fn stdio_exits_cleanly_when_stdin_closes() {
    let mut server = StdioServer::start(&[]);
    initialize(&mut server);
    server.stdin.take();
    assert!(
        server.wait_exit(Duration::from_secs(5)),
        "pixel-ai --stdio did not exit after stdin closed"
    );
}
