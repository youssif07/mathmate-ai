-- Enable pgvector extension for semantic retrieval over professor sheets
create extension if not exists vector;

create table if not exists public.courses (
  id text primary key,
  code text not null,
  name text not null,
  professor_style text not null,
  created_at timestamptz default now()
);

create table if not exists public.professor_documents (
  id uuid primary key default gen_random_uuid(),
  course_id text references public.courses(id) on delete cascade,
  title text not null,
  content text not null,
  embedding vector(768),
  uploaded_at timestamptz default now()
);

-- Storage bucket for raw professor PDFs & scanned sheets
insert into storage.buckets (id, name, public)
values ('professor-sheets', 'professor-sheets', false)
on conflict (id) do nothing;

-- Row Level Security: public read for courses/docs, write restricted to service_role Edge Function
alter table public.courses enable row level security;
alter table public.professor_documents enable row level security;

create policy "Allow public read on courses"
  on public.courses for select using (true);

create policy "Allow public read on professor_documents"
  on public.professor_documents for select using (true);
