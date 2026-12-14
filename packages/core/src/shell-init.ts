export type SupportedShell = "bash" | "powershell";

export const generateShellInit = (shell: SupportedShell): string => {
  if (shell === "bash") {
    return [
      "# traceish bash hook",
      'export ISH_SESSION="${ISH_SESSION:-bash-$$}"',
      'export ISH_ORIGIN="${ISH_ORIGIN:-human}"',
      "_traceish_preexec() {",
      '  [[ -n "${TRACEISH_IN_PROMPT:-}" ]] && return',
      "  _TRACEISH_CMD=\"$BASH_COMMAND\"",
      '  export ISH_TRACE="$(node -e \'console.log(crypto.randomUUID())\' 2>/dev/null || echo $$)"',
      "  traceish emit --app bash --type shell.exec.start --data \"{\\\"input\\\":\\\"$_TRACEISH_CMD\\\"}\" >/dev/null 2>&1 || true",
      "}",
      "_traceish_precmd() {",
      "  local ec=$?",
      "  TRACEISH_IN_PROMPT=1",
      '  if [[ -n "${_TRACEISH_CMD:-}" ]]; then',
      "    traceish emit --app bash --type shell.exec.exit --data \"{\\\"exitCode\\\":$ec}\" >/dev/null 2>&1 || true",
      "    unset _TRACEISH_CMD",
      "  fi",
      "  unset TRACEISH_IN_PROMPT",
      "}",
      "trap '_traceish_preexec' DEBUG",
      'PROMPT_COMMAND="_traceish_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    ].join("\n");
  }

  return [
    "# traceish PowerShell hook",
    "if (-not $env:ISH_SESSION) { $env:ISH_SESSION = \"pwsh-$PID\" }",
    "if (-not $env:ISH_ORIGIN) { $env:ISH_ORIGIN = \"human\" }",
    "function Invoke-TraceishCommand {",
    "  param([Parameter(Mandatory)][string]$Command)",
    "  $env:ISH_TRACE = [guid]::NewGuid().ToString()",
    "  traceish emit --app powershell --type shell.exec.start --data (@{ input = $Command } | ConvertTo-Json -Compress) 2>$null",
    "  Invoke-Expression $Command",
    "  $ec = $LASTEXITCODE",
    "  traceish emit --app powershell --type shell.exec.exit --data (@{ exitCode = $ec } | ConvertTo-Json -Compress) 2>$null",
    "}",
  ].join("\n");
};
