# Sourced by the profiled bash before its script: every command is traced with its time and stack.
if [ -n "${FA_TRACE:-}" ]; then
  exec 9>>"$FA_TRACE"
  BASH_XTRACEFD=9
  PS4=$'+\tfa\t${EPOCHREALTIME}\t${BASH_SOURCE}\t${LINENO}\t${FUNCNAME[*]}\t'
  unset BASH_ENV
  set -x
fi
