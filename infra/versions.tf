# Pinned on purpose: the Cloudflare provider's v5 rewrite renamed resources and changed schemas. Bump with `tofu plan`
# showing no changes afterwards.
terraform {
  required_version = ">= 1.8.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

# Credentials come from the environment for the duration of a run, never from a file:
#   CLOUDFLARE_API_TOKEN   a user API token with "Workers R2 Storage: Edit" and "API Tokens: Edit"
provider "cloudflare" {}
