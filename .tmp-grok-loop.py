"""
Reproduce the grok-4.7 loop through the deployed router.

Drives a real agent loop against /v1/messages with grokcli/grok-4.7: execute the
tools the model asks for, feed results back, and watch for the "let me read it"
loop in the screenshots.
"""
import json, urllib.request, urllib.error

KEY = "br_28601be17f2c035dd7d806ff1860f71012f80ca73832643d"
URL = "https://api.trolygv.com/v1/messages"
MODEL = "grokcli/grok-4.7"

TOOLS = [
    {"name": "Read", "description": "Read a file from disk", "input_schema": {"type": "object", "properties": {"file_path": {"type": "string"}}, "required": ["file_path"]}},
    {"name": "Grep", "description": "Search file contents for a pattern", "input_schema": {"type": "object", "properties": {"pattern": {"type": "string"}}, "required": ["pattern"]}},
    {"name": "Edit", "description": "Replace a string in a file", "input_schema": {"type": "object", "properties": {"file_path": {"type": "string"}, "old_string": {"type": "string"}, "new_string": {"type": "string"}}, "required": ["file_path", "old_string", "new_string"]}},
]

FS = {
    "app/controllers/ContactController.php": "<?php\nnamespace App\\Controllers;\nuse App\\Helpers\\Mailer;\nclass ContactController extends BaseController {\n  private const MAX_NAME_LENGTH = 120;\n  private const MAX_EMAIL_LENGTH = 190;\n  public function handle() { $m = new Mailer(); }\n}\n",
    "app/helpers/Mailer.php": "<?php\nnamespace App\\Helpers;\nclass Mailer { public function send($to, $body) { return mail($to, 'C', $body); } }\n",
    "reasoningReplay.ts": "export function rememberReasoningReplay() {}\nexport function reasoningItemsOf() {}\n",
}
read_once = set()


def execute(name, args):
    if name == "Read":
        p = args.get("file_path", "")
        if p in read_once:
            return "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead."
        read_once.add(p)
        return FS.get(p, "Error: file not found: " + p)
    if name == "Grep":
        pat = args.get("pattern", "")
        hits = []
        for path, body in FS.items():
            for i, line in enumerate(body.split("\n"), 1):
                if any(tok and tok in line for tok in pat.replace("|", " ").split()):
                    hits.append(path + ":" + str(i) + ":" + line.strip())
                    break
        return "\n".join(hits) or "No matches"
    if name == "Edit":
        p = args.get("file_path", "")
        body = FS.get(p, "")
        old, new = args.get("old_string", ""), args.get("new_string", "")
        if old and old in body:
            FS[p] = body.replace(old, new, 1)
            return "Edited " + p
        return "Error: old_string not found in " + p
    return "Unknown tool"


def ask(messages):
    body = json.dumps({"model": MODEL, "max_tokens": 4096, "stream": False, "tools": TOOLS, "messages": messages}).encode()
    req = urllib.request.Request(URL, data=body, headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json", "anthropic-version": "2023-06-01"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=240))
    except urllib.error.HTTPError as e:
        print("  HTTP " + str(e.code) + ": " + e.read().decode()[:300])
        return None


messages = [{"role": "user", "content": [{"type": "text", "text":
    "Add input validation to app/controllers/ContactController.php using the constants already defined. "
    "Read what you need, then make the edit and stop."}]}]

seen_wasted = 0
for turn in range(1, 11):
    d = ask(messages)
    if d is None:
        break
    text = "".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text")
    calls = [b for b in d.get("content", []) if b.get("type") == "tool_use"]
    print("\n--- turn " + str(turn) + " --- stop_reason=" + str(d.get("stop_reason")))
    print("  text:", repr(text[:100]))
    for c in calls:
        print("   -> " + c["name"] + " " + json.dumps(c.get("input"))[:80] + "  id=" + str(c.get("id")))

    if not calls:
        print("\n  DONE after", turn, "turn(s); wasted calls seen:", seen_wasted)
        break

    messages.append({"role": "assistant", "content": d["content"]})
    results = []
    for c in calls:
        out = execute(c["name"], c.get("input") or {})
        if out.startswith("Wasted call"):
            seen_wasted += 1
            print("      -> WASTED")
        results.append({"type": "tool_result", "tool_use_id": c["id"], "content": out})
    messages.append({"role": "user", "content": results})
else:
    print("\n  LOOPED — 10 turns, wasted calls:", seen_wasted)