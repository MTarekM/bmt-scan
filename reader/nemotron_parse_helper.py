#!/usr/bin/env python3
"""Nemotron Parse helper for the BMT laptop reader.

Runs NVIDIA's free Nemotron 3.5 Parse page reader on this computer's NVIDIA
graphics card, so the laptop reader can test it next to the other models.
Nothing leaves the computer: the model is downloaded once from Hugging Face,
then everything runs offline, listening only on 127.0.0.1.

Setup, once (needs an NVIDIA card and Python 3.10 or newer):
    pip install torch --index-url https://download.pytorch.org/whl/cu124
    pip install transformers torchvision timm pillow
Run, and keep the window open while the reader works:
    python nemotron_parse_helper.py
The first run downloads about 1.3 GB.

Without an NVIDIA card it says so and stops; the reader then skips Nemotron Parse.
"""
import base64
import io
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8765
MODEL_ID = "nvidia/Nemotron-3.5-Parse"
# Plain text only: no boxes, no layout classes (from the model card's prompt table).
TASK_PROMPT = "</s><s><no_bbox><no_classes><output_plain><predict_text_in_pic>"
ALLOWED_ORIGINS = {"null", ""}  # the reader is opened as a local file (Origin: null)

STATE = {"ready": False, "gpu": False, "device": "", "error": ""}
MODEL = PROCESSOR = GEN = None


def load():
    global MODEL, PROCESSOR, GEN
    try:
        import torch
    except ImportError:
        STATE["error"] = "PyTorch is not installed (see the setup lines at the top of this file)."
        return
    if not torch.cuda.is_available():
        STATE["error"] = "No NVIDIA graphics card found, so Nemotron Parse is skipped on this computer."
        return
    STATE["gpu"] = True
    STATE["device"] = torch.cuda.get_device_name(0)
    try:
        from transformers import AutoModel, AutoProcessor, GenerationConfig
        print("Loading", MODEL_ID, "on", STATE["device"], "(first run downloads about 1.3 GB)...", flush=True)
        MODEL = AutoModel.from_pretrained(MODEL_ID, trust_remote_code=True, dtype=torch.bfloat16).to("cuda").eval()
        PROCESSOR = AutoProcessor.from_pretrained(MODEL_ID, trust_remote_code=True)
        GEN = GenerationConfig.from_pretrained(MODEL_ID)
        GEN.max_new_tokens = 8744
        STATE["ready"] = True
    except Exception as e:  # report, do not crash: the reader shows the message
        STATE["error"] = "Could not load Nemotron Parse: %s" % e


def parse_image(b64):
    import torch
    from PIL import Image
    image = Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")
    inputs = PROCESSOR(images=[image], text=TASK_PROMPT, return_tensors="pt", add_special_tokens=False).to("cuda")
    with torch.inference_mode():
        out = MODEL.generate(**inputs, generation_config=GEN)
    return PROCESSOR.batch_decode(out, skip_special_tokens=True)[0].strip()


class Handler(BaseHTTPRequestHandler):
    def _origin_ok(self):
        return self.headers.get("Origin", "") in ALLOWED_ORIGINS

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204 if self._origin_ok() else 403)
        if self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()

    def do_GET(self):
        if self.path != "/health":
            return self._send(404, {"error": "not found"})
        self._send(200, dict(STATE, model=MODEL_ID))

    def do_POST(self):
        if self.path != "/parse":
            return self._send(404, {"error": "not found"})
        if not self._origin_ok():
            return self._send(403, {"error": "only the local reader may use this"})
        if not STATE["ready"]:
            return self._send(503, {"error": STATE["error"] or "not ready"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if n > 40 * 1024 * 1024:
                return self._send(413, {"error": "page image too large"})
            req = json.loads(self.rfile.read(n) or b"{}")
            self._send(200, {"text": parse_image(req["image"])})
        except Exception as e:
            self._send(500, {"error": str(e)})

    def log_message(self, fmt, *args):
        pass


def main():
    if "--no-model" not in sys.argv:  # --no-model: answer /health only (for testing the reader)
        load()
    if "--no-model" in sys.argv:
        print("Test mode: no model loaded.", flush=True)
    else:
        print(STATE["error"] or ("Nemotron Parse is ready on %s." % STATE["device"]), flush=True)
    if STATE["error"] and not STATE["gpu"] and "--no-model" not in sys.argv:
        print("Nothing to run here. You can close this window.", flush=True)
    print("Listening on http://127.0.0.1:%d (local only). Leave this window open while the reader works." % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
