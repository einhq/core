# upload-reaper — remove the uploads sent in pieces that were given up on.
#
# Each upload in the spool is a file of its own in its account's folder, written to as each piece
# arrives, or a folder of its own with a file for each piece, as Nextcloud's apps send one. What is
# unchanged for CFG_UPLOAD_EXPIRES_HOURS was abandoned, and the server already answers for it as
# gone. One that arrived whole is kept as long, to tell a sender that missed the answer where it was
# stored. A folder goes with all its pieces, never one piece by its own age: each that arrives changes
# the folder, and an upload that goes on without its first would be put together wrong. Hourly, and the
# first pass runs at boot.
echo upload-reaper: starting
while true; do
  minutes=$(( ${CFG_UPLOAD_EXPIRES_HOURS:-24} * 60 ))
  find "$UPLOAD_SPOOL_PATH" -mindepth 2 -maxdepth 2 -type f -mmin +$minutes | while read -r path; do
    rm -f "$path"
  done
  find "$UPLOAD_SPOOL_PATH" -mindepth 2 -maxdepth 2 -type d -mmin +$minutes | while read -r path; do
    rm -rf "$path"
  done

  sleep 3600
done
