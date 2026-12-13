#!/usr/bin/env bash
set -e
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

ansible-playbook -i inventories/lab.yml objects.yml
ansible-playbook -i inventories/lab.yml vpn_star_community.yml
ansible-playbook -i inventories/lab.yml rules_branch.yml
ansible-playbook -i inventories/lab.yml rules_branch_https.yml
ansible-playbook -i inventories/lab.yml rules_dc.yml
ansible-playbook -i inventories/lab.yml rules_dc_https.yml
