# Sync the lab code and publish the policy packages

<a href="https://checkpointsw-devsec.github.io/DemoLab-Guides/PlayBooks/Shared-Books/Sync_and_publish_Policy/" target="_blank" rel="noopener noreferrer">Open HTML Version (open in a new Tab)</a>

The objects and policy packages used in the labs are defined as Ansible playbooks. Copy them from GitHub to the lab GitLab, then run them from AWX.

## Sync the lab code to GitLab

On the HQ-Windows machine, open a PowerShell window and go to `C:\users\student\downloads`:

```
.\Import-DemoLabToGitLab.ps1 -DeleteScope All -Apply
```

<div align="center">

![Import-DemoLabToGitLab output](./images/sync-repo.png)

</div>

## Get the policy packages (AWX)

To get the policy packages for this lab:

Open the Firefox browser and click the prepared AWX (Ansible Works) bookmark.

<div align="center">

![awx Bookmark](./images/awx-bookmark.png)

</div>

For credentials, see [Lab network topology](https://checkpointsw-devsec.github.io/DemoLab-Guides/PlayBooks/Shared-Books/index.html)

Go to **Templates** and launch "Flow-SD-WAN".

<div align="center">

![Start-Flow](./images/start-flow-sd-wan.png)

</div>

The Ansible scripts are synced from the master repository on GitHub

<a href="https://github.com/checkpointsw-devsec/DemoLab-Guides/tree/main/Lab-Code" target="_blank" rel="noopener noreferrer">Open github-URL</a>

to the GitLab instance installed in this lab environment.

The flow output shows the playbooks used in this flow. `tmp` is the abbreviation for Template:
- tmp_objects (definition of the Objects that are used by Community or Policy packages)
- tmp_VPN-Community (definition of the VPN Community Object)
- tmp_branch-rules (definition of the rules for branch-Office Policy Package)
- tmp_DC-Rules(definition of the rules for Data Center Policy Package)

<div align="center">

![flow-monitoring](./images/flow-monitoring.png)

</div>

After a successful run of "Flow-SD-WAN", the objects used in this lab are available in SmartConsole.

Please check Policy packages:

<div align="center">

![policy packages](./images/policy-packages.png)

</div>

For more information about AWX or GitLab, see: [GitLab](https://github.com/checkpointsw-devsec/DemoLab-Guides/blob/main/PlayBooks/Shared-Books/GitLab/GitLab.md) [AWX](https://github.com/checkpointsw-devsec/DemoLab-Guides/blob/main/PlayBooks/Shared-Books/AWX/AWX.md)
