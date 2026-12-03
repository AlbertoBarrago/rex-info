# Demo recording for the README.
# Regenerate with:  npm run build && vhs demo/demo.tape
# Uses synthetic data only (scripts/demo-setup.sh): a throwaway repo in a temp
# dir, a fake gh that answers from a fixture (no network, no GitHub account),
# fake agents with a fake Claude Code session and steps declared through
# `rex-info steps` (one advances mid-recording), and a local listener; the
# cleanup step stops them all.

Output demo/rex-info.gif
Output demo/rex-info.mp4

Require node

Set Shell zsh
Set FontSize 18
Set Width 680
Set Height 980
Set Padding 20
Set Theme "Catppuccin Mocha"
Set TypingSpeed 50ms
Set WindowBar Colorful
Set WindowBarSize 36

Hide
Type "d=$(scripts/demo-setup.sh start) && clear"
Enter
Sleep 3s
Type "CLAUDE_CONFIG_DIR=$d/claude REX_INFO_STATE_DIR=$d/state PATH=$d/bin:$PATH node dist/cli.js ui -C $d/linkshelf"
Enter
Sleep 2.5s
Show

Sleep 3s

# Move over the changed files
Type "j"
Sleep 900ms
Type "j"
Sleep 900ms
Type "j"
Sleep 1.2s
Type "k"
Sleep 900ms
Type "k"
Sleep 900ms
Type "k"
Sleep 1.5s

# Time for the claude agent to move to its next step (ADVANCE_AFTER in scripts/demo-setup.sh)
Sleep 4s

# Show the agents and servers in each worktree, then hide them
Type "p"
Sleep 4s
Type "p"
Sleep 1.5s

# Refresh
Type "r"
Sleep 2s

Hide
Type "q"
Sleep 500ms
Type "scripts/demo-setup.sh cleanup $d"
Enter
Sleep 1s
