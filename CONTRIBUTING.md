# Contributing to NotchMon

Thank you for your interest in contributing to NotchMon!

NotchMon is an open-source Cinnamon extension that is still in beta.
Contributions of all kinds are welcome, especially bug fixes, rendering
and stability improvements, performance optimizations, documentation,
and carefully scoped feature additions.

## Before You Start

Please keep the current state of the project in mind:

-   NotchMon is still under active development.
-   Known rendering issues and instability may be present.
-   Some features are experimental and may not work reliably.
-   Stability is not guaranteed, so test changes in a non-critical
    environment.

For major changes, open an issue first so the approach can be discussed
before significant work begins.

## Ways to Contribute

You can help by:

-   Reporting bugs and unexpected behavior.
-   Investigating and fixing rendering issues.
-   Improving Cinnamon compatibility and runtime stability.
-   Optimizing performance and resource usage.
-   Improving accessibility and usability.
-   Suggesting or implementing new features.
-   Improving documentation and installation instructions.

## Reporting Bugs

When opening a bug report, include as much of the following information
as possible:

1.  **Environment:** Linux distribution, Cinnamon version, and display
    session (X11 or Wayland, if applicable).
2.  **NotchMon version:** The version or commit you are testing.
3.  **Steps to reproduce:** A clear sequence of actions that triggers
    the issue.
4.  **Expected behavior:** What you thought should happen.
5.  **Actual behavior:** What happened instead.
6.  **Logs:** Relevant errors from Looking Glass, the terminal, or
    system logs. Remove personal information before sharing logs.
7.  **Screenshots or recordings:** Include them when they help explain a
    visual issue.

Please check existing issues before opening a new one, to avoid
duplicate reports.

## Development Guidelines

NotchMon is organized into modules for its extension lifecycle,
services, UI, helpers, and experimental features.

When making changes:

-   Keep changes focused and avoid unrelated refactoring.
-   Follow the existing module structure and coding style.
-   Prefer clear names and small, maintainable functions.
-   Avoid adding dependencies unless they are genuinely necessary.
-   Keep optional or experimental functionality isolated where
    practical.
-   Do not silently change existing settings, shortcuts, or user-facing
    behavior.
-   Consider performance: avoid unnecessary polling, timers, signal
    handlers, and repeated resource creation.
-   Clean up signals, timers, actors, and other resources when they are
    no longer needed.

If a change affects multiple modes or shared UI components, check that
existing modes continue to behave correctly.

## Testing Changes

Before submitting a pull request:

1.  Review your changes for obvious errors.
2.  Test the affected feature in a Cinnamon session.
3.  Check that the extension can be enabled and disabled without leaving
    the desktop in a broken state.
4.  Check relevant Looking Glass and terminal output for errors.
5.  Test related modes and settings when your change could affect shared
    components.
6.  Mention anything you could not test.

Because NotchMon is in beta, testing may expose existing issues. Please
distinguish problems introduced by your changes from issues that were
already present.

## Pull Requests

Pull requests are welcome for bug fixes, improvements, and new features.

A useful pull request should:

-   Explain what changed and why.
-   Reference the related issue, if one exists.
-   Describe how the change was tested.
-   Include screenshots or recordings for visual changes when useful.
-   Mention known limitations or follow-up work.
-   Keep the diff focused and reasonably easy to review.

For large or potentially disruptive changes, discuss the proposal in an
issue before opening the pull request.

## Experimental Features

Clipboard and Record are experimental features and are disabled by
default.

Changes involving experimental functionality should preserve that
separation where possible. Avoid making experimental features load or
run by default unless the change has been discussed and its impact is
understood.

## Communication

Be respectful and constructive when reporting issues, discussing
proposals, or reviewing contributions. Technical disagreements are
normal; focus on evidence, maintainability, and the project's goals.

## Thank You

Every useful report, test, fix, documentation improvement, and
suggestion helps move NotchMon forward. Thank you for helping improve
the project!
