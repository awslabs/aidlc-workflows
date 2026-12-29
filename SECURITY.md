# Security Policy

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or public announcements.**

AI-DLC is maintained by AWS. Report a suspected vulnerability through AWS's
coordinated vulnerability disclosure process:

- email **<aws-security@amazon.com>**, or
- use the form at **<https://aws.amazon.com/security/vulnerability-reporting/>**

You will receive an acknowledgement. Please include:

- the affected component (rule, stage, agent, hook, tool, harness, or release channel),
- the version or commit you observed it on,
- steps to reproduce, and
- the impact you expect.

Describe any credential or secret involved — **do not paste live secrets** into
the report.

## Scope

This policy covers the AI-DLC framework in this repository and the artifacts it
publishes (the native release channel and the copy-channel runtime). A defect in
a project a person builds *with* AI-DLC belongs to that project, not here.

## Handling

A maintainer triages the report privately;
a fix and any advisory are coordinated through the AWS process above before
public disclosure.
