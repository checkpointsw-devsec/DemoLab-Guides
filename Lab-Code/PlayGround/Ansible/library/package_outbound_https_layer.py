#!/usr/bin/python
"""Assign a package's outbound HTTPS layer using the play's existing management session."""

from ansible.module_utils.basic import AnsibleModule
from ansible.module_utils.connection import Connection, ConnectionError


def main():
    module = AnsibleModule(
        argument_spec=dict(package=dict(type="str", required=True), layer=dict(type="str", required=True)),
        supports_check_mode=True,
    )
    connection = Connection(module._socket_path)
    package = module.params["package"]
    layer = module.params["layer"]

    def request(command, payload):
        try:
            status, response = connection.send_request("/web_api/" + command, payload)
        except ConnectionError as error:
            module.fail_json(msg=str(error))
        if status != 200:
            module.fail_json(msg=f"{command} failed for {package}: {response}")
        return response

    current = request("show-package", {"name": package, "details-level": "standard"})
    layers = current.get("https-inspection-layers") or {}
    outbound = layers.get("outbound-https-layer") or {}
    changed = outbound.get("name") != layer
    if changed and not module.check_mode:
        request("set-package", {"name": package, "https-inspection-layers": {"outbound-https-layer": layer}})
    module.exit_json(changed=changed)


if __name__ == "__main__":
    main()
