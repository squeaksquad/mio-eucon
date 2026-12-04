#import <Foundation/Foundation.h>

#include <arpa/inet.h>
#include <dns_sd.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/socket.h>
#include <unistd.h>

#include <mutex>
#include <set>
#include <thread>

static volatile sig_atomic_t gRunning = 1;
static std::mutex gTraceMutex;
static std::mutex gCommandMutex;
static int gCommandFd = -1;
static std::set<int> gClientFds;
static const long DEFAULT_TRACE_MAX_BYTES = 5L * 1024L * 1024L;

static void onSignal(int sig) {
    (void)sig;
    gRunning = 0;
}

static NSData *dataFromHex(NSString *hex) {
    NSMutableData *data = [NSMutableData dataWithCapacity:[hex length] / 2];
    for (NSUInteger i = 0; i + 1 < [hex length]; i += 2) {
        unsigned int value = 0;
        NSString *byteString = [hex substringWithRange:NSMakeRange(i, 2)];
        [[NSScanner scannerWithString:byteString] scanHexInt:&value];
        uint8_t byte = (uint8_t)value;
        [data appendBytes:&byte length:1];
    }
    return data;
}

static NSArray<NSData *> *packetsFromCsvHex(NSString *csvHex) {
    if (!csvHex || [csvHex length] == 0) return @[];

    NSMutableArray<NSData *> *packets = [NSMutableArray array];
    NSArray<NSString *> *parts = [csvHex componentsSeparatedByString:@","];
    for (NSString *part in parts) {
        NSString *trimmed = [part stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if ([trimmed length] == 0) continue;
        [packets addObject:dataFromHex(trimmed)];
    }
    return packets;
}

static NSData *infoResponse(void) {
    return dataFromHex(@"0b00000000000050001d1000000000ff8e786c98b51c01007f0000010000000000000000000000000000000000000000000000000000000000000000000003ff00200800008000400101000000000000");
}

static NSData *descriptorResponse(void) {
    return dataFromHex(@"0d0000000000040453312d427279616e732d4d6163426f6f6b2d50726f2d30000000000000000000000000000000000000000000000000003655b322fa9e7700000400000000000000000000000000000000000000000000000000000000000000000000000000006655b322fa9e77000fa054000000000000000000000000000000000000000000000000000000000000000000000000005655b322fa9e7700129854000000000000000000000000000000000000000000000000000000000000000000000000008654b322fa9e770015905400000000000000000000000000000000000000000000000000000000000000000000000000f654b322fa9e7700188854000000000000000000000000000000000000000000000000000000000000000000000000002654b322fa9e77001b8054000000000000000000000000000000000000000000000000000000000000000000000000001654b322fa9e77001e7854000000000000000000000000000000000000000000000000000000000000000000000000004654b322fa9e770021705400000000000000000000000000000000000000000000000000000000000000000000000000b657b322fa9e770024685400000000000000000000000000000000000000000000000000000000000000000000000000e657b322fa9e770027605400000000000000000000000000000000000000000000000000000000000000000000000000d657b322fa9e77002a5854000000000000000000000000000000000000000000000000000000000000000000000000000657b322fa9e77002d5054000000000000000000000000000000000000000000000000000000000000000000000000007657b322fa9e770030485400000000000000000000000000000000000000000000000000000000000000000000000000a656b322fa9e7700334054000000000000000000000000000000000000000000000000000000000000000000000000009656b322fa9e770036385400000000000000000000000000000000000000000000000000000000000000000000000000c656b322fa9e7700393054000000000000000000000000000000000000000000000000000000000000000000000000003656b322fa9e77003c2854000000000000000000000000000000000000000000000000000000000000000000000000006656b322fa9e77003f2054000000000000000000000000000000000000000000000000000000000000000000000000005656b322fa9e7700421854000000000000000000000000000000000000000000000000000000000000000000000000008651b322fa9e770045105400000000000000000000000000000000000000000000000000000000000000000000000000f651b322fa9e770048085400");
}

static void writeAll(int fd, NSData *data) {
    const uint8_t *bytes = (const uint8_t *)[data bytes];
    NSUInteger remaining = [data length];
    while (remaining > 0) {
        ssize_t n = write(fd, bytes, remaining);
        if (n < 0) {
            if (errno == EINTR) continue;
            perror("write");
            return;
        }
        bytes += n;
        remaining -= (NSUInteger)n;
    }
}

static void tracePacket(FILE *trace,
                        const char *tracePath,
                        long traceMaxBytes,
                        const char *direction,
                        const uint8_t *bytes,
                        size_t length) {
    if (!trace) return;

    std::lock_guard<std::mutex> lock(gTraceMutex);
    if (tracePath && traceMaxBytes > 0) {
        long pos = ftell(trace);
        if (pos >= traceMaxBytes) {
            freopen(tracePath, "w", trace);
        }
    }
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    fprintf(trace, "{\"t\":%lld.%09ld,\"dir\":\"%s\",\"len\":%zu,\"hex\":\"",
            (long long)ts.tv_sec,
            ts.tv_nsec,
            direction,
            length);
    for (size_t i = 0; i < length; ++i) {
        fprintf(trace, "%02x", bytes[i]);
    }
    fprintf(trace, "\"}\n");
    fflush(trace);
}

static void writeAndTrace(int fd, NSData *data, FILE *trace, const char *tracePath, long traceMaxBytes, const char *label) {
    tracePacket(trace, tracePath, traceMaxBytes, label, (const uint8_t *)[data bytes], [data length]);
    writeAll(fd, data);
}

static void logReadyStateLocked(void) {
    fprintf(stderr,
            "[proxy] ready clients=%lu command=%d\n",
            (unsigned long)gClientFds.size(),
            gCommandFd >= 0 ? 1 : 0);
}

static void setCommandFd(int fd) {
    std::lock_guard<std::mutex> lock(gCommandMutex);
    gClientFds.insert(fd);
    gCommandFd = fd;
    logReadyStateLocked();
}

static void clearCommandFd(int fd) {
    std::lock_guard<std::mutex> lock(gCommandMutex);
    gClientFds.erase(fd);
    if (gCommandFd == fd) gCommandFd = -1;
    logReadyStateLocked();
}

static void addClientFd(int fd) {
    std::lock_guard<std::mutex> lock(gCommandMutex);
    gClientFds.insert(fd);
    logReadyStateLocked();
}

static bool sendRuntimePackets(NSArray<NSData *> *packets, FILE *trace, const char *tracePath, long traceMaxBytes) {
    if ([packets count] == 0) return false;

    std::set<int> fds;
    {
        std::lock_guard<std::mutex> lock(gCommandMutex);
        if (gCommandFd >= 0) fds.insert(gCommandFd);
        for (int clientFd : gClientFds) fds.insert(clientFd);
    }

    if (fds.empty()) {
        fprintf(stderr, "[proxy] runtime command ignored; no command channel ready\n");
        return false;
    }

    fprintf(stderr, "[proxy] sending %lu runtime command packets to %lu clients\n",
            (unsigned long)[packets count],
            (unsigned long)fds.size());
    for (int fd : fds) {
        for (NSData *packet in packets) {
            writeAndTrace(fd, packet, trace, tracePath, traceMaxBytes, "surface-to-eucontrol-runtime-command");
            usleep(30000);
        }
    }
    return true;
}

static void handleCommandLine(char *line, FILE *trace, const char *tracePath, long traceMaxBytes) {
    char *start = line;
    while (*start == ' ' || *start == '\t') start++;
    char *end = start + strlen(start);
    while (end > start && (end[-1] == '\n' || end[-1] == '\r' || end[-1] == ' ' || end[-1] == '\t')) {
        *--end = '\0';
    }
    if (*start == '\0') return;
    if (strncmp(start, "quit", 4) == 0 || strncmp(start, "exit", 4) == 0) {
        gRunning = 0;
        return;
    }
    if (strncmp(start, "hex ", 4) == 0) start += 4;

    NSString *hex = [NSString stringWithUTF8String:start];
    NSArray<NSData *> *packets = packetsFromCsvHex(hex);
    sendRuntimePackets(packets, trace, tracePath, traceMaxBytes);
}

static void sendTestPacketsIfNeeded(int clientFd,
                                    NSArray<NSData *> *testPackets,
                                    FILE *trace,
                                    const char *tracePath,
                                    long traceMaxBytes,
                                    bool *testPacketsSent,
                                    const char *reason) {
    if (*testPacketsSent || [testPackets count] == 0) return;

    fprintf(stderr, "[proxy] sending %lu test command packets after %s\n",
            (unsigned long)[testPackets count],
            reason);
    for (NSData *packet in testPackets) {
        fprintf(stderr, "[proxy] write test command %lu bytes\n", (unsigned long)[packet length]);
        writeAndTrace(clientFd, packet, trace, tracePath, traceMaxBytes, "surface-to-eucontrol-test-command");
        usleep(30000);
    }
    *testPacketsSent = true;
}

static int makeListenSocket(uint16_t *portOut) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("socket");
        return -1;
    }

    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(0);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(fd);
        return -1;
    }

    socklen_t len = sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &len) < 0) {
        perror("getsockname");
        close(fd);
        return -1;
    }

    if (listen(fd, 8) < 0) {
        perror("listen");
        close(fd);
        return -1;
    }

    *portOut = ntohs(addr.sin_port);
    return fd;
}

static void registerCallback(DNSServiceRef service,
                             DNSServiceFlags flags,
                             DNSServiceErrorType errorCode,
                             const char *name,
                             const char *regtype,
                             const char *domain,
                             void *context) {
    (void)service;
    (void)flags;
    (void)context;
    if (errorCode == kDNSServiceErr_NoError) {
        fprintf(stderr, "[proxy] published %s.%s%s\n", name, regtype, domain);
    } else {
        fprintf(stderr, "[proxy] publish failed err=%d\n", errorCode);
    }
}

static NSData *makeInitialTxtRecord(NSString *lmac) {
    NSDictionary<NSString *, NSData *> *txtDict = @{
        @"lmac": [lmac dataUsingEncoding:NSUTF8StringEncoding],
    };
    return [NSNetService dataFromTXTRecordDictionary:txtDict];
}

static NSData *makeIdentityTxtRecord(NSString *hmac, NSString *lmac, NSString *hostName) {
    NSDictionary<NSString *, NSData *> *txtDict = @{
        @"lmac": [lmac dataUsingEncoding:NSUTF8StringEncoding],
        @"host": [hostName dataUsingEncoding:NSUTF8StringEncoding],
        @"hmac": [hmac dataUsingEncoding:NSUTF8StringEncoding],
    };
    return [NSNetService dataFromTXTRecordDictionary:txtDict];
}

static NSData *makeReadyTxtRecord(NSString *hmac, NSString *lmac, NSString *hostName, NSString *discoverable) {
    NSDictionary<NSString *, NSData *> *txtDict = @{
        @"hmac": [hmac dataUsingEncoding:NSUTF8StringEncoding],
        @"D": [discoverable dataUsingEncoding:NSUTF8StringEncoding],
        @"lmac": [lmac dataUsingEncoding:NSUTF8StringEncoding],
        @"host": [hostName dataUsingEncoding:NSUTF8StringEncoding],
    };
    return [NSNetService dataFromTXTRecordDictionary:txtDict];
}

static NSData *makeAvidControlTxtRecord(NSString *lmac, uint16_t port, NSString *version) {
    NSDictionary<NSString *, NSData *> *txtDict = @{
        @"d": [@"0" dataUsingEncoding:NSUTF8StringEncoding],
        @"hbs": [@"1" dataUsingEncoding:NSUTF8StringEncoding],
        @"lmac": [lmac dataUsingEncoding:NSUTF8StringEncoding],
        @"Port": [[NSString stringWithFormat:@"%u", port] dataUsingEncoding:NSUTF8StringEncoding],
        @"version": [version dataUsingEncoding:NSUTF8StringEncoding],
    };
    return [NSNetService dataFromTXTRecordDictionary:txtDict];
}

static void updateTxt(DNSServiceRef service, NSData *txt, const char *label) {
    DNSServiceErrorType err = DNSServiceUpdateRecord(service,
                                                     NULL,
                                                     0,
                                                     (uint16_t)[txt length],
                                                     [txt bytes],
                                                     0);
    fprintf(stderr, "[proxy] update TXT %s err=%d\n", label, err);
}

static void pumpConnection(int clientFd,
                           DNSServiceRef service,
                           NSString *hmac,
                           NSString *lmac,
                           NSString *hostName,
                           FILE *trace,
                           const char *tracePath,
                           long traceMaxBytes,
                           NSArray<NSData *> *testPackets,
                           int testAfterRead,
                           bool avidControlMode) {
    addClientFd(clientFd);
    uint8_t buf[4096];
    int payloadCount = 0;
    bool identityTxtPublished = false;
    bool descriptorSent = false;
    bool testPacketsSent = false;
    size_t postHandshakeBytes = 0;
    int verboseReads = 0;
    while (gRunning) {
        ssize_t n = read(clientFd, buf, sizeof(buf));
        if (n == 0) {
            fprintf(stderr, "[proxy] client disconnected\n");
            break;
        }
        if (n < 0) {
            if (errno == EINTR) continue;
            perror("read");
            break;
        }

        payloadCount++;
        tracePacket(trace, tracePath, traceMaxBytes, "eucontrol-to-surface", buf, (size_t)n);

        bool verbose = verboseReads < 24 || n == 4;
        if (verbose) {
            fprintf(stderr, "[proxy] read #%d %zd bytes:", payloadCount, n);
            ssize_t limit = n < 64 ? n : 64;
            for (ssize_t i = 0; i < limit; ++i) {
                fprintf(stderr, " %02x", buf[i]);
            }
            if (n > limit) fprintf(stderr, " ...");
            fprintf(stderr, "\n");
            verboseReads++;
        }

        if (!avidControlMode && !identityTxtPublished && payloadCount == 1) {
            updateTxt(service, makeIdentityTxtRecord(hmac, lmac, hostName), "identity");
            identityTxtPublished = true;
        }

        if (payloadCount == 1 && n == 80) {
            NSData *resp = infoResponse();
            fprintf(stderr, "[proxy] write info response %lu bytes\n", (unsigned long)[resp length]);
            writeAndTrace(clientFd, resp, trace, tracePath, traceMaxBytes, "surface-to-eucontrol-info");
            continue;
        }

        if (payloadCount > 1) {
            postHandshakeBytes += (size_t)n;
        }

        // EUCON 5.5 sent the descriptor request as one small read in our first
        // capture. EUCON 5.8 sends the same phase split into an 8 byte header
        // plus larger chunks. Answer once the post-handshake request reaches
        // the size real MC2ulator answered at.
        if (!descriptorSent && postHandshakeBytes >= 1452) {
            NSData *resp = descriptorResponse();
            fprintf(stderr, "[proxy] write descriptor response %lu bytes after %zu post-handshake bytes\n",
                    (unsigned long)[resp length],
                    postHandshakeBytes);
            writeAndTrace(clientFd, resp, trace, tracePath, traceMaxBytes, "surface-to-eucontrol-descriptor");
            descriptorSent = true;
        } else if (n == 4) {
            NSData *resp = dataFromHex(@"03000000");
            fprintf(stderr, "[proxy] write keepalive response 4 bytes\n");
            writeAndTrace(clientFd, resp, trace, tracePath, traceMaxBytes, "surface-to-eucontrol-keepalive");
            if (descriptorSent) {
                setCommandFd(clientFd);
                sendTestPacketsIfNeeded(clientFd,
                                        testPackets,
                                        trace,
                                        tracePath,
                                        traceMaxBytes,
                                        &testPacketsSent,
                                        "first post-descriptor keepalive");
            }
        }

        if (descriptorSent && testAfterRead > 0 && payloadCount >= testAfterRead) {
            sendTestPacketsIfNeeded(clientFd,
                                    testPackets,
                                    trace,
                                    tracePath,
                                    traceMaxBytes,
                                    &testPacketsSent,
                                    "configured read threshold");
        }
    }
    clearCommandFd(clientFd);
    close(clientFd);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        signal(SIGINT, onSignal);
        signal(SIGTERM, onSignal);

        int seconds = 300;
        if (argc > 1) seconds = MAX(10, atoi(argv[1]));
        const char *ifaceName = argc > 2 ? argv[2] : "en0";
        NSString *hmac = argc > 3 ? [NSString stringWithUTF8String:argv[3]] : @"6C-1F-F7-5E-70-8A";
        NSString *lmac = argc > 4 ? [NSString stringWithUTF8String:argv[4]] : @"8e-78-6c-98-b5-1C";
        NSString *serviceName = argc > 5 ? [NSString stringWithUTF8String:argv[5]] : @"Avid S1 Sim (S1-Bryans-MacBook-Pro-0)";
        NSString *hostName = argc > 6 ? [NSString stringWithUTF8String:argv[6]] : @"Bryans-MacBook-Pro";
        double readyDelay = argc > 7 ? atof(argv[7]) : 2.0;
        NSString *txtMode = getenv("SURFACE_PROXY_TXT_MODE")
            ? [NSString stringWithUTF8String:getenv("SURFACE_PROXY_TXT_MODE")]
            : @"s1";
        NSString *avidControlVersion = getenv("SURFACE_PROXY_AVID_CONTROL_VERSION")
            ? [NSString stringWithUTF8String:getenv("SURFACE_PROXY_AVID_CONTROL_VERSION")]
            : @"2026.4.0";
        const char *tracePath = getenv("SURFACE_PROXY_TRACE");
        const char *testHex = getenv("SURFACE_PROXY_TEST_HEX");
        int testAfterRead = getenv("SURFACE_PROXY_TEST_AFTER_READ")
            ? atoi(getenv("SURFACE_PROXY_TEST_AFTER_READ"))
            : 0;
        long traceMaxBytes = getenv("SURFACE_PROXY_TRACE_MAX_BYTES")
            ? atol(getenv("SURFACE_PROXY_TRACE_MAX_BYTES"))
            : DEFAULT_TRACE_MAX_BYTES;
        if (traceMaxBytes <= 0) traceMaxBytes = DEFAULT_TRACE_MAX_BYTES;
        FILE *trace = NULL;
        NSArray<NSData *> *testPackets = packetsFromCsvHex(testHex ? [NSString stringWithUTF8String:testHex] : nil);
        if (tracePath && tracePath[0]) {
            trace = fopen(tracePath, "a");
            if (!trace) {
                fprintf(stderr, "[proxy] could not open trace %s: %s\n", tracePath, strerror(errno));
            } else {
                fprintf(stderr, "[proxy] tracing packets to %s capped at %ld bytes\n", tracePath, traceMaxBytes);
            }
        }
        if ([testPackets count] > 0) {
            fprintf(stderr, "[proxy] armed %lu test command packets from SURFACE_PROXY_TEST_HEX afterRead=%d\n",
                    (unsigned long)[testPackets count],
                    testAfterRead);
        }
        uint32_t interfaceIndex = if_nametoindex(ifaceName);
        if (interfaceIndex == 0) {
            fprintf(stderr, "[proxy] interface %s not found; using all interfaces\n", ifaceName);
        }

        uint16_t port = 0;
        int listenFd = makeListenSocket(&port);
        if (listenFd < 0) return 2;

        BOOL avidControlMode = [txtMode caseInsensitiveCompare:@"avid-control"] == NSOrderedSame;
        NSData *txt = avidControlMode
            ? makeAvidControlTxtRecord(lmac, port, avidControlVersion)
            : makeInitialTxtRecord(lmac);

        DNSServiceRef service = NULL;
        DNSServiceErrorType regErr = DNSServiceRegister(&service,
                                                        0,
                                                        interfaceIndex,
                                                        [serviceName UTF8String],
                                                        "_EuConProxy._tcp",
                                                        "local.",
                                                        NULL,
                                                        htons(port),
                                                        (uint16_t)[txt length],
                                                        [txt bytes],
                                                        registerCallback,
                                                        NULL);
        if (regErr != kDNSServiceErr_NoError) {
            fprintf(stderr, "[proxy] DNSServiceRegister failed err=%d\n", regErr);
            close(listenFd);
            return 3;
        }

        fprintf(stderr, "[proxy] listening on TCP port %u for %d seconds; Bonjour in-process ifaceHint=%s index=%u service=\"%s\" hmac=%s lmac=%s host=%s\n",
                port, seconds, ifaceName, interfaceIndex,
                [serviceName UTF8String], [hmac UTF8String], [lmac UTF8String], [hostName UTF8String]);
        fprintf(stderr, "[proxy] TXT mode=%s\n", [txtMode UTF8String]);

        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
        NSDate *readyAt = [NSDate dateWithTimeIntervalSinceNow:readyDelay];
        bool publishedReady = false;
        while (gRunning && [[NSDate date] compare:deadline] == NSOrderedAscending) {
            @autoreleasepool {
                if (!avidControlMode && readyDelay >= 0 && !publishedReady && [[NSDate date] compare:readyAt] != NSOrderedAscending) {
                    NSData *readyTxt = makeReadyTxtRecord(hmac, lmac, hostName, @"0");
                    updateTxt(service, readyTxt, "D=0");
                    publishedReady = true;
                }

                fd_set rfds;
                FD_ZERO(&rfds);
                FD_SET(listenFd, &rfds);
                int maxFd = listenFd;
                if (!isatty(STDIN_FILENO)) {
                    FD_SET(STDIN_FILENO, &rfds);
                    if (STDIN_FILENO > maxFd) maxFd = STDIN_FILENO;
                }
                int dnsFd = DNSServiceRefSockFD(service);
                if (dnsFd >= 0) {
                    FD_SET(dnsFd, &rfds);
                    if (dnsFd > maxFd) maxFd = dnsFd;
                }
                struct timeval tv;
                tv.tv_sec = 0;
                tv.tv_usec = 50000;
                int ready = select(maxFd + 1, &rfds, NULL, NULL, &tv);
                if (ready > 0 && dnsFd >= 0 && FD_ISSET(dnsFd, &rfds)) {
                    DNSServiceProcessResult(service);
                }
                if (ready > 0 && !isatty(STDIN_FILENO) && FD_ISSET(STDIN_FILENO, &rfds)) {
                    char line[4096];
                    if (fgets(line, sizeof(line), stdin)) {
                        handleCommandLine(line, trace, tracePath, traceMaxBytes);
                    } else {
                        clearerr(stdin);
                    }
                }
                if (ready > 0 && FD_ISSET(listenFd, &rfds)) {
                    struct sockaddr_in peer;
                    socklen_t peerLen = sizeof(peer);
                    int clientFd = accept(listenFd, (struct sockaddr *)&peer, &peerLen);
                    if (clientFd >= 0) {
                        char ip[INET_ADDRSTRLEN] = {0};
                        inet_ntop(AF_INET, &peer.sin_addr, ip, sizeof(ip));
                        fprintf(stderr, "[proxy] accepted %s:%u\n", ip, ntohs(peer.sin_port));
                        std::thread([clientFd,
                                     service,
                                     hmac,
                                     lmac,
                                     hostName,
                                     trace,
                                     tracePath,
                                     traceMaxBytes,
                                     testPackets,
                                     testAfterRead,
                                     avidControlMode]() {
                            @autoreleasepool {
                                pumpConnection(clientFd,
                                               service,
                                               hmac,
                                               lmac,
                                               hostName,
                                               trace,
                                               tracePath,
                                               traceMaxBytes,
                                               testPackets,
                                               testAfterRead,
                                               avidControlMode);
                            }
                        }).detach();
                    }
                }
            }
        }

        if (trace) fclose(trace);
        DNSServiceRefDeallocate(service);
        close(listenFd);
        fprintf(stderr, "[proxy] done\n");
    }
    return 0;
}
