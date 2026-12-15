alter table public.order_items add column if not exists sort_no integer;

create index if not exists idx_order_items_order_sort on public.order_items (order_id, sort_no);

select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = 'order_items' and column_name = 'sort_no';
