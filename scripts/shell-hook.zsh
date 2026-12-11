# Loads the orchestrator dev shell only inside this checkout.
# Source it from ~/.zshrc. Elsewhere it only compares paths and never runs direnv.
typeset -g _CTRL_HARNESS_ROOT=${${(%):-%x}:A:h:h}

_ctrl_harness_env() {
  # Run direnv inside the checkout, and once more after leaving it so it unloads.
  if [[ $PWD/ == $_CTRL_HARNESS_ROOT/* || -n ${DIRENV_DIR:-} ]]; then
    # The orchestrator direnv.toml hides the long list of changed variables.
    eval "$(DIRENV_CONFIG=$_CTRL_HARNESS_ROOT/scripts/direnv direnv export zsh)"
  fi
}

autoload -Uz add-zsh-hook
add-zsh-hook chpwd _ctrl_harness_env
_ctrl_harness_env
