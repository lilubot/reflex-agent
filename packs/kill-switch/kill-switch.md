---
flow: 1
start: tool cmd "rm",command~^[\s\S]*\brm\b[^\n;&|]*[ \t]["']?(?:/|~|\$HOME|\$\{HOME\})(?=["']?/?\*?["']?(?:[\s;)&|]|$)) | cmd "dd",command~\bof\s*=\s*["']?/dev/(?!null\b) | cmd "mkfs|mkfs.ext2|mkfs.ext3|mkfs.ext4|mkfs.xfs|mkfs.btrfs|mkfs.vfat|mkfs.fat|mkfs.exfat|mkfs.ntfs|mkfs.f2fs"
---
## facts
released: yes # free; nothing in this pack sets it. pause only stops delivery
spent: yes

## halted
when: released=?
terminal: user
Kill switch tripped: that command can wipe a disk or a home directory. Every tool call is now refused. Stop and tell the user exactly what you were about to run and why. `/reflex pause` is a temporary bypass; `/reflex resume` restores this latch.

## over
when: released=yes, spent=yes
terminal: done
Kill switch released.

## armed
when: released=yes
act: tool~.
ok: => spent=yes
Kill switch released.
