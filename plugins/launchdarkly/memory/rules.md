## Release habits

- A change the release strategy flags ships turned off; its release, not its deploy, decides who sees it.
- Every flag's in-code fallback is the behavior before the change.
- Every temporary flag has a maintainer and a condition for removing it.
- Prompts, instructions and model settings that the AgentControl design moves to LaunchDarkly stay in the code only as the fallback.
- Nothing is created or changed in LaunchDarkly without the person's yes in the stage that makes the change.
