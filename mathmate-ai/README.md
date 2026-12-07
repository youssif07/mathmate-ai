# MathMate AI – Learn Mathematics the Way Your Professor Teaches It

A bilingual (English LTR & Arabic RTL) university mathematics AI tutor that analyzes uploaded professor lecture sheets and model answers, extracts solving methodologies and notation conventions, and solves new student questions (text, PDF, or handwritten/scanned images) using Retrieval-Augmented Generation (RAG).

## Architecture & Security
- **Frontend**: React 18 + Vite + TypeScript + Tailwind CSS + KaTeX + PDF.js (hosted statically on **GitHub Pages**).
- **Backend & RAG**: **Supabase** PostgreSQL (`pgvector`) + Supabase Edge Functions (Deno) + Gemini 2.5 Pro/Flash Vision & Reasoning.
- **Secret Isolation**: AI API keys (`GEMINI_API_KEY`) and `ADMIN_PASSCODE` are stored exclusively in Supabase Edge Function Secrets and never bundled into the GitHub Pages frontend.

## Quick Setup & GitHub Pages Deployment

### 1. Configure Supabase Backend
1. Create a project at [supabase.com](https://supabase.com).
2. Open the **SQL Editor** and execute `supabase/migrations/001_init_rag.sql`.
3. Deploy the Edge Function and set secrets:
   ```bash
   npx supabase login
   npx supabase link --project-ref YOUR_PROJECT_ID
   npx supabase secrets set GEMINI_API_KEY=your_gemini_key ADMIN_PASSCODE=your_secret_passcode
   npx supabase functions deploy solve-math
   ```

### 2. Push to GitHub & Enable GitHub Pages
1. Create a GitHub repository named `mathmate-ai` (or update `base` in `vite.config.ts` to match your repo name).
2. Add two secrets in **GitHub Repository Settings → Secrets and variables → Actions**:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
3. Enable **GitHub Actions** in **Settings → Pages → Build and deployment → Source**.
4. Push to `main`:
   ```bash
   npm install
   git init
   git add .
   git commit -m "Deploy MathMate AI"
   git branch -M main
   git remote add origin https://github.com/YOUR_USERNAME/mathmate-ai.git
   git push -u origin main
   ```
