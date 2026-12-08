-- Additive optional diagnostics only. Apply to production ONLY with approval.
-- Existing route, attendance, payroll and identity tables are unchanged.
CREATE TABLE IF NOT EXISTS lff_tracking_diagnostics (
  row_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sample_id VARCHAR(128) NOT NULL, session_id VARCHAR(128) NOT NULL,
  employee_id VARCHAR(128) NOT NULL, company_id VARCHAR(128) NOT NULL,
  observed_at DATETIME(3) NOT NULL, payload JSON NOT NULL, received_at DATETIME(3) NOT NULL,
  UNIQUE KEY uq_diagnostic_sample (sample_id),
  KEY idx_diagnostic_scope (company_id, employee_id, observed_at, row_id),
  KEY idx_diagnostic_expiry (observed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
