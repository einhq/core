# repairs — run what mends data an earlier release stored wrong, once each on this installation.
#
# Five minutes after the start, so that EiN is up and its modules are set up first, and hourly from
# then on: for a module updated while EiN runs, and for one that waits or failed and is tried again.
echo repairs: starting
sleep 300
while true; do
  # With the settings and the modules' commands there are now, those of modules kept to groups too.
  (. /etc/bashrc; [ -r /etc/bashrc.d/admin ] && . /etc/bashrc.d/admin; repairs run)
  sleep 3600
done
