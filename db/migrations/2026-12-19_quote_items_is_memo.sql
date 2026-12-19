alter table public.quote_items add column if not exists is_memo boolean not null default false;

select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'quote_items' and column_name = 'is_memo';
