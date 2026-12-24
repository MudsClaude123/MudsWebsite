-- Run once in Supabase: Dashboard → SQL Editor → New query → paste → Run.
-- Stores every website enquiry (main site and Share Recovery site).

create table if not exists public.enquiries (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  name        text not null,
  phone       text not null,
  email       text,
  service     text not null,
  query       text,
  source      text not null,
  form        text,
  status      text not null default 'New',
  notes       text
);

create index if not exists enquiries_created_at_idx on public.enquiries (created_at desc);

-- Lock the table: no public access. Only the website's server (secret key) can write,
-- and your team reads it in the Supabase dashboard.
alter table public.enquiries enable row level security;

-- Newer Supabase projects do not give the API roles access to tables made in
-- the SQL Editor. Let the server-side secret key (service_role) read and write.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.enquiries to service_role;
