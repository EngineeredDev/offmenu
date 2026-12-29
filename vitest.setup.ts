// Dev-only. Runs before each test file: the tests must not depend on the developer's shell, so the
// variable that picks a platform configuration is cleared. A test that needs it
// sets it in a child process or in its own `env` argument.
delete process.env.OFFMENU_CONFIG;
// The fixtures are the example configuration, which every tool that reaches a cloud refuses (config/load.ts).
process.env.OFFMENU_EXAMPLE_CONFIG_OK = "1";
