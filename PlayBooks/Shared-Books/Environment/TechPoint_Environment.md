<a id="overview"></a>

# TechPoint Environment

Use the map to identify your lab machines. Then open the instructor's invitation to sign in to a Windows desktop and reach the gateways, routers and services from inside the lab.

[Markdown source](https://github.com/checkpointsw-devsec/DemoLab-Guides/blob/main/PlayBooks/Shared-Books/Environment/TechPoint_Environment.md)

## Contents

- [Part 1: Lab topology](#introduction)
- [Part 2: Connect to the lab](#how-to-connect)
- [Part 3: Credentials & services](#credentials)
  - [HQ-Linux](#hq-linux)
  - [Branch-Linux](#branch-linux)
- [Part 4: Open a desktop](#how-to-access)
- [Part 5: Reset or revert a VM](#reset-or-revert-a-vm)

---

<a id="introduction"></a>

## 1: Read the lab topology

The diagram places HQ on the left and the branches on the right, with the ISP1 and ISP2 routers between them.

- **HQ:** A domain controller, a Windows 10 client, a Linux client and four full Gaia gateways: two ElasticXL and two with VSNext enabled.
- **Branch 1:** A Windows 10 client, a Linux client and a full Gaia gateway in ElasticXL mode.
- **Branch 2:** An embedded Gaia gateway in a cluster.

Open the [interactive lab network topology](https://checkpointsw-devsec.github.io/DemoLab-Guides/PlayBooks/Shared-Books/index.html) to search by name or address, then select a device to see its interfaces and available credentials under **Details**.

<div align="center">

![HQ, Branch 1 and Branch 2 connected through the two ISP routers](https://github.com/user-attachments/assets/00713b2e-c73f-4ab4-9876-8205d622c3c5)

*Lab topology diagram*

</div>

---

<a id="how-to-connect"></a>

## 2: Start your lab session

1. Open the web link in the instructor's invitation email.
2. Select **VM List**. Allow 5–10 minutes for the virtual machines to start.
3. Open the admin PC desktop tab. The web console also lets you chat with the instructor or share your desktop for help.

<div align="center">

![VM List in the lab web console](https://github.com/user-attachments/assets/558e509c-7e12-4bbe-838e-ee2e102f601f)

*Use VM List to find the machines in your session.*

</div>

---

<a id="credentials"></a>

## 3: Find credentials and lab services

For Windows, use the [desktop sign-in details](https://github.com/checkpointsw-devsec/DemoLab-Guides/blob/main/PlayBooks/Shared-Books/Environment/TechPoint_Environment.md#how-to-access). For HQ-Linux, RADIUS, GitLab and AWX, use the [service logins in the environment guide](https://github.com/checkpointsw-devsec/DemoLab-Guides/blob/main/PlayBooks/Shared-Books/Environment/TechPoint_Environment.md#how-to-connect). If your instructor issued different credentials, use those for your session.

<a id="hq-linux"></a>

### HQ-Linux

Open these services from the lab admin PC, not from your own computer:

- [HQ RADIUS administration](http://10.160.201.40/daloradius/login.php)
- [GitLab](https://gitlab.cp-demo.lab) for code and playbooks
- [AWX](https://gitlab.cp-demo.lab:8443) for automation jobs
- **Squid proxy:** port `3128`; configuration file `/etc/squid/squid.conf`.

<a id="branch-linux"></a>

### Branch-Linux

The [branch RADIUS service](http://10.160.201.60/daloradius/login.php) and Squid proxy are enabled but are not used in the exercise. The branch proxy uses the same port and configuration path as HQ.

---

<a id="how-to-access"></a>

## 4: Open a desktop and reach other devices

1. Choose **HQ-Win10** or **Branch-Win10** for the site you want to work in.

   <div align="center">

   ![HQ-Win10 and Branch-Win10 desktop tabs](https://github.com/user-attachments/assets/32fdaa1d-2bdb-492d-b2f5-194cbbe2fd24)

   </div>

2. Send **Ctrl+Alt+Del** using the web console's control. Sign in with the `student` account and the [Windows lab credentials](#credentials). Select or add your preferred keyboard layout.

   <div align="center">

   ![Windows sign-in screen in the remote desktop](https://github.com/user-attachments/assets/a0191d16-0a67-4d91-a2d6-1490b06b2c95)

   </div>

3. Open **MobaXterm** and choose the saved session for HQ, either branch or a router.

   <div align="center">

   ![MobaXterm session list for the lab devices](https://github.com/user-attachments/assets/ac02aad2-e9bf-4d50-9063-a14865b084cf)

   </div>

---

<a id="reset-or-revert-a-vm"></a>

## 5: Reset or revert a VM

Return to **VM List** and select the affected virtual machine. Check its name and site before choosing the reset or revert action.

> **⚠️ Before reverting**
>
> Confirm the snapshot with the instructor. Reverting discards changes made since that snapshot.

<div align="center">

![VM selection for recovery in the lab console](https://github.com/user-attachments/assets/de697f17-87ae-42bf-8e3a-d5a41ca1355d)

</div>
