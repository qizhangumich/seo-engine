-- Repair jsonb values written as JSON *strings* by the first cloud run (postgres.js double-encoding,
-- fixed in shared/src/db/index.ts). Idempotent: only string-typed values are re-parsed.

do $$
declare c record;
begin
  for c in
    select table_name, column_name from information_schema.columns
     where table_schema = 'public' and data_type = 'jsonb'
  loop
    execute format(
      'update public.%I set %I = (%I #>> ''{}'')::jsonb where jsonb_typeof(%I) = ''string''',
      c.table_name, c.column_name, c.column_name, c.column_name);
  end loop;
end $$;
