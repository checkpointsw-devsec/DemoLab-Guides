#!/usr/bin/env bash
set -e
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

exec ansible-playbook -i inventories/lab.yml site.yml "$@"
