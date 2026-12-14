output "fly_apps" {
  description = "Each environment's Fly app, for infra/push-fly-secrets."
  value       = local.fly_apps
}

output "fly_secrets" {
  description = "Each Fly app's secrets as `fly secrets import` reads them (app-env.tf). Sensitive: infra/push-fly-secrets.ps1 (or .sh) imports them."
  value       = local.fly_secrets_file
  sensitive   = true

  # The mistakes a typo in Bitwarden would make, caught before anything reaches Fly.
  precondition {
    condition     = var.staging_session_secret != var.production_session_secret
    error_message = "Staging and production must not share a SESSION_SECRET."
  }
  precondition {
    condition     = length(var.staging_session_secret) >= 32 && length(var.production_session_secret) >= 32
    error_message = "A SESSION_SECRET should be at least 32 characters (openssl rand -hex 32)."
  }
  precondition {
    condition     = var.staging_feedback_secret != var.production_feedback_secret
    error_message = "Staging and production must not share a FEEDBACK_SECRET."
  }
  precondition {
    condition     = length(var.staging_feedback_secret) >= 32 && length(var.production_feedback_secret) >= 32
    error_message = "A FEEDBACK_SECRET should be at least 32 characters (openssl rand -hex 32)."
  }
  # fly secrets import reads an unquoted "#" as a comment and strips surrounding quotes (app-env.tf).
  precondition {
    condition     = alltrue([for secrets in values(local.fly_secrets) : alltrue([for value in values(secrets) : !can(regex("[\r\n#]|^[\"']", value))])])
    error_message = "A Fly secret contains a line break or #, or starts with a quote, which fly secrets import would change. Choose another."
  }
  precondition {
    condition     = alltrue([for environment, secrets in local.fly_secrets : length(setintersection(keys(secrets), local.fly_toml_env[environment])) == 0])
    error_message = "A Fly secret has the name of a setting in fly/<environment>.toml's [env], which it would override."
  }
}
