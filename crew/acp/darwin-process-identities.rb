# Read-only macOS process identities: one `pid ppid pgid uniqueid` line per readable process, or only for a pid given
# as an argument. The kernel's unique id is never reused and rises with creation order.
require 'fiddle'

int = Fiddle::TYPE_INT
ptr = Fiddle::TYPE_VOIDP
libproc = Fiddle.dlopen('/usr/lib/libproc.dylib')
listpids = Fiddle::Function.new(libproc['proc_listpids'], [int, int, ptr, int], int)
pidinfo = Fiddle::Function.new(libproc['proc_pidinfo'], [int, int, Fiddle::TYPE_LONG_LONG, ptr, int], int)

pids = ARGV.map { |arg| Integer(arg) }
if pids.empty?
  estimate = listpids.call(1, 0, nil, 0) # PROC_ALL_PIDS
  abort 'proc_listpids failed' unless estimate > 0
  buffer = Fiddle::Pointer.malloc(estimate * 2)
  used = listpids.call(1, 0, buffer, estimate * 2)
  abort 'proc_listpids failed or truncated' unless used > 0 && used < estimate * 2
  pids = buffer[0, used].unpack('l*')
end

# PROC_PIDT_BSDINFOWITHUNIQID (18, XNU proc_info_private.h): proc_bsdinfo (136 bytes; ppid at 16, pgid at 100),
# then proc_uniqidentifierinfo (56 bytes; p_uniqueid after its 16-byte uuid).
size = 192
info = Fiddle::Pointer.malloc(size)
pids.each do |pid|
  next unless pid > 0 && pidinfo.call(pid, 18, 0, info, size) == size
  record = info[0, size]
  puts [pid, record[16, 4].unpack1('L'), record[100, 4].unpack1('L'), record[152, 8].unpack1('Q')].join(' ')
end
