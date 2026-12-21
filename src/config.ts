import * as fs from 'fs';
import { GuardianConfig, GuardianConfigSchema, FEE_PAYER_SECRET_ENV_VAR } from './types';

/**
 * Load and validate a guardian config from a JSON file.
 *
 * The fee-payer secret may come from the file or from the
 * TTL_GUARDIAN_FEE_PAYER_SECRET environment variable; the environment value
 * wins. Loading throws a descriptive error (never echoing any secret) when the
 * file is missing, invalid, or has no usable fee-payer secret.
 */
export function loadConfig(filePath: string): GuardianConfig {
  let raw: unknown;
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    raw = JSON.parse(content);
  } catch (err) {
    throw new Error(`Failed to read config file '${filePath}': ${(err as Error).message}`);
  }

  const result = GuardianConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid guardian config:\n${issues}`);
  }

  const config = result.data;
  const envSecret = process.env[FEE_PAYER_SECRET_ENV_VAR];
  if (envSecret !== undefined && envSecret.length > 0) {
    config.feePayerSecret = envSecret;
  }
  if (config.feePayerSecret === undefined) {
    throw new Error(
      `Invalid guardian config: feePayerSecret is missing. Provide it in the config file or set the ${FEE_PAYER_SECRET_ENV_VAR} environment variable.`,
    );
  }
  return config;
}
