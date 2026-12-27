# The prompt. Its last part, which doesn't show, marks its end (OSC 133;B): the
# page types a command only after it.
PS1='\[\033[1;3$(($? ? 1 : 6))m\]⎈\[\033[0m\] \[\033]133;B\007\]'
export PS1 ENV=/usr/lib/kw/shrc
alias k=kubectl
export LANG=C.UTF-8 # for tmux, which else draws its lines in ASCII
