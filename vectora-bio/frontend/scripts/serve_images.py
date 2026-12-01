"""Run the image function (api/images.py) locally for `npm run dev`.

Vercel runs api/images.py as a serverless function in production. During local development
Next.js forwards /api/images to this server instead (see next.config.ts).

    python scripts/serve_images.py        (from frontend/, with numpy and Pillow installed)
"""

import importlib.util
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("images_function", HERE.parent / "api" / "images.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5328

if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), module.handler)
    print(f"Image function on http://127.0.0.1:{PORT}/api/images", flush=True)
    server.serve_forever()
