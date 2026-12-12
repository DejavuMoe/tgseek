# A tiny local service: answers every connection on 127.0.0.1:<port> with "svc-ok".
use strict;
use IO::Socket::INET;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $ARGV[0], Listen => 8, ReuseAddr => 1)
  or die "listen: $!\n";
while (my $client = $server->accept) {
  print $client "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsvc-ok";
  close $client;
}
