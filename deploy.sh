#!/bin/bash
# Builds the site, uploads dist/ to S3, invalidates CloudFront.
set -euo pipefail

S3_BUCKET="www.sharkfood.com"
CLOUDFRONT_DISTRIBUTION_ID="E2H76RSG93HSS5"
AWS_REGION="eu-central-1"
export AWS_PROFILE="sharkfood"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Refuse to deploy anything that isn't committed and pushed
if [ -n "$(git status --porcelain)" ]; then
    echo "error: working tree is not clean — commit or stash first" >&2
    exit 1
fi
git fetch -q origin
if [ -n "$(git rev-list "@{u}..HEAD" 2>/dev/null)" ]; then
    echo "error: local commits not pushed — push first" >&2
    exit 1
fi

./build.sh

echo ">>> Uploading to s3://$S3_BUCKET/"
# HTML goes last so the new version only flips once its assets exist
aws s3 sync dist/ "s3://$S3_BUCKET/" --region "$AWS_REGION" --exclude "*.html" --exclude "*.DS_Store"
# Route pages become extensionless keys, plus a trailing-slash twin, each with its own link-preview tags
(cd dist && find . -name '*.html' ! -path ./index.html) | while read -r page; do
    page="${page#./}"
    for key in "${page%.html}" "${page%.html}/"; do
        aws s3api put-object --bucket "$S3_BUCKET" --key "$key" --body "dist/$page" --region "$AWS_REGION" \
            --content-type "text/html" --cache-control "no-cache, must-revalidate" >/dev/null </dev/null
    done
done
# no-cache so browsers always revalidate HTML; assets are immutable under their hash dir
aws s3 cp dist/index.html "s3://$S3_BUCKET/index.html" --region "$AWS_REGION" \
    --cache-control "no-cache, must-revalidate"

# Wildcard also clears cached SPA-fallback error responses on route paths
echo ">>> Invalidating /* on $CLOUDFRONT_DISTRIBUTION_ID"
aws cloudfront create-invalidation --distribution-id "$CLOUDFRONT_DISTRIBUTION_ID" --paths "/*" >/dev/null

HASH=$(git rev-parse --short HEAD)
echo ">>> Removing old version directories (keeping $HASH)"
for prefix in $(aws s3api list-objects-v2 --bucket "$S3_BUCKET" --delimiter / \
        --query 'CommonPrefixes[].Prefix' --output text --region "$AWS_REGION"); do
    dir="${prefix%/}"
    # only git-short-hash directories are versions; downloads/ etc. are not hex
    if [[ "$dir" =~ ^[0-9a-f]{7,12}$ && "$dir" != "$HASH" ]]; then
        aws s3 rm "s3://$S3_BUCKET/$prefix" --recursive --region "$AWS_REGION" >/dev/null
        echo "    removed $dir"
    fi
done

echo "Deployed -> https://sharkfood.com/"
