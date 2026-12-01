# Deploying vectora-bio publicly

The public site runs entirely on **Vercel** (free Hobby plan). There is no API server, no database and nothing to keep awake.

| Piece | Where | How |
| --- | --- | --- |
| Website (Next.js, `frontend/`) | Vercel | Built from GitHub on every push. |
| Analysis results, profile pages, plate maps, search, benchmarks | `frontend/public/data/` | Precomputed by `scripts/export_static.py` (about 11,800 answers, 18 MB) and served as static files from Vercel's CDN. |
| Comparisons (agreement maps, scores) | The visitor's browser | Computed from the consensus profiles in `public/data/profiles.bin` (`frontend/lib/compare.ts`). |
| Cell images | `frontend/api/images.py`, a Vercel Python Function | Renders a field on demand from the public Cell Painting Gallery on AWS; Vercel's CDN caches each image for a year, so it is rendered once. |

**Parameters are presets.** Each analysis offers the parameter combinations listed in `frontend/lib/presets.json` (results to show; annotated-only; CRISPR/ORF; similar-compound evidence on or off; excluding stress-like compounds). Every combination is precomputed, so changing one is instant. To offer more, add values there and re-run the export.

The FastAPI backend (`backend/`) is still the engine: the export runs every request through it in-process. It is used for development and for building the data, not deployed.

---

## 1. Build the data

Run this whenever `data/processed/`, the presets or the analysis code change. From `vectora-bio/`, with the backend's virtual environment (no database server is needed: compound and gene metadata come from `data/processed/metadata/`, and the benchmarks are re-run with the default seed):

```powershell
backend\.venv\Scripts\python.exe scripts/export_static.py
```

It takes about 6 minutes and needs internet access once (to look up each plate's image folder in the Cell Painting Gallery). It writes:

- `frontend/public/data/` (the site's data), and
- `frontend/api/_plates.json` (the plates the image function may read).

Commit both. They are derived data of about 18 MB; unchanged files produce identical bytes, so re-exports only add what changed.

## 2. Deploy on Vercel

1. On vercel.com, **Add New → Project**, import the GitHub repository, and set **Root Directory** to `vectora-bio/frontend`. Vercel detects Next.js for the site and, from `requirements.txt`, the Python image function in `api/`.
2. **No environment variables are needed.** If the project still has `NEXT_PUBLIC_API_BASE_URL` from the old setup, delete it.
3. Deploy. Every push to the default branch redeploys.

**Check it:**

- The sidebar footer reads `Ready · 817 profiles`.
- Running any analysis returns instantly; in the browser's Network tab, requests go to `/data/...json.gz`.
- Images load; `https://<your-site>/api/images?plate=BR00117010&well=F08&field=5&channels=DNA,ER,Mito&size=540` returns a PNG. The first request for an image takes about 1–3 s; repeats come from the CDN (`x-vercel-cache: HIT`).

## 3. Retire the old services

Once the new deployment works:

- **Render:** delete the `cellscope-api` service (service → **Settings → Delete Web Service**).
- **Docker Hub:** the `cellscope-api` repository is no longer used; delete it if you like.
- **Neon:** delete the project (project → **Settings → Delete project**). The site does not use a database any more.
- **cron-job.org:** delete the keep-awake job.

## Local development

```powershell
cd frontend
npm run dev
```

and, in a second terminal, a local copy of the image function (it needs numpy and Pillow; the backend's environment has both):

```powershell
..\backend\.venv\Scripts\python.exe scripts\serve_images.py
```

`next.config.ts` forwards `/api/images` to it in development. The backend (`uvicorn app.main:app`, with Docker Postgres) is only needed to work on the analyses themselves.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| "This combination of parameters is not available on this site" | The request is not a preset: add it to `frontend/lib/presets.json` and re-run the export. |
| Analyses or pages say "not found in this dataset" | `frontend/public/data` is missing or out of date: re-run the export and commit it. |
| Images show "Could not reach the Cell Painting Gallery" | Temporary AWS issue; the function retries and the image retries in the browser. |
| Images fail on Vercel but work locally | Check the function's logs in Vercel (**Deployments → Functions → api/images.py**); `frontend/api/_plates.json` must be committed. |
