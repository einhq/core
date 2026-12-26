# volatile-check — the clock of volatile-check, which marks the files made from others whose bytes
# are gone from the volatile tier, so that the modules that made them make them again.
#
# A check is due a week after the last, or at once where the folder has no record of one: it was
# emptied, or EiN was restored from a backup without it. A minute after the start, so that what
# reacts to a marked file is running by then, and hourly from then on.
echo volatile-check: starting
sleep 60
while true; do
  volatile-check --if-due
  sleep 3600
done
