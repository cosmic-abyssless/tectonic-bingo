# Everything that varies. Values come from terraform.tfvars (copy terraform.tfvars.example; it is ignored by git) or
# TF_VAR_* environment variables. Nothing here is a secret except state_passphrase, which is why it is the one with no
# place in a file.

variable "state_passphrase" {
  description = "Encrypts the state (see backend.tf). From the password manager, as TF_VAR_state_passphrase."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.state_passphrase) >= 16
    error_message = "Use at least 16 characters."
  }
}

variable "cloudflare_account_id" {
  description = "The Cloudflare account that holds the R2 buckets (it is in every R2 URL)."
  type        = string
}

variable "github_owner" {
  description = "The GitHub user or organisation that owns the repository."
  type        = string
  default     = "cosmic-abyssless"
}

variable "github_repository" {
  description = "The repository name (without the owner)."
  type        = string
  default     = "tectonic-bingo"
}

variable "backup_bucket_name" {
  description = "The R2 bucket the database replica and the uploads are backed up to (deploy/README.md, Backups)."
  type        = string
  default     = "tectonic-backups"
}

variable "backup_bucket_location" {
  description = "R2 location hint for the backup bucket: ENAM (Eastern North America) keeps it near the Fly apps (iad)."
  type        = string
  default     = "ENAM"
}
