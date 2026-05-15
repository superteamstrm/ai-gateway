-- Idempotent creation of the test database alongside the development one.
-- Runs only on the first container start (empty data volume).
SELECT 'CREATE DATABASE gateway_test OWNER gateway'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'gateway_test')
\gexec

GRANT ALL PRIVILEGES ON DATABASE gateway_test TO gateway;
