const COMMANDS = [
  "init",
  "uninstall",
  "status",
  "list",
  "undo",
  "redo",
  "pick",
  "diff",
  "log",
  "show",
  "restore",
  "find",
  "export",
  "snap",
  "run",
  "stats",
  "prune",
  "config",
  "mcp",
  "completion",
  "help",
];

export function completionScript(shell: string): string {
  const words = COMMANDS.join(" ");
  switch (shell) {
    case "bash":
      return `# unwreck bash completion: add to ~/.bashrc:  eval "$(unwreck completion bash)"
_unwreck() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${words}" -- "$cur") )
  else
    COMPREPLY=( $(compgen -f -- "$cur") )
  fi
}
complete -o default -F _unwreck unwreck
`;
    case "zsh":
      return `# unwreck zsh completion: add to ~/.zshrc:  eval "$(unwreck completion zsh)"
_unwreck() {
  if (( CURRENT == 2 )); then
    compadd ${words}
  else
    _files
  fi
}
compdef _unwreck unwreck
`;
    case "fish":
      return `# unwreck fish completion: unwreck completion fish > ~/.config/fish/completions/unwreck.fish
complete -c unwreck -f -n "__fish_use_subcommand" -a "${words}"
`;
    default:
      throw new Error("Usage: unwreck completion bash|zsh|fish");
  }
}
