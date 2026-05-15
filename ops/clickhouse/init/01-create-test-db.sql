-- Idempotent creation of the test database alongside the development one.
-- Runs only on the first container start (empty data volume).
CREATE DATABASE IF NOT EXISTS gateway_test;
