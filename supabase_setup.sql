-- Temp email storage table
create table if not exists public.temp_emails (
  email text primary key,
  messages jsonb default '[]'::jsonb,
  otp_codes jsonb default '[]'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- Timestamps trigger helper
create or replace function public.set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists temp_emails_set_updated_at on public.temp_emails;
create trigger temp_emails_set_updated_at
before update on public.temp_emails
for each row
execute procedure public.set_updated_at();

