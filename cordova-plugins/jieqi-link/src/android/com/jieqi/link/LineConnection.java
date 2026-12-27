package com.jieqi.link;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * One framed line connection over any byte stream (TCP socket or Bluetooth RFCOMM socket).
 *
 * Frames are UTF-8 NDJSON lines terminated by '\n'. A line longer than {@link #MAX_LINE_BYTES} is a
 * protocol error: the reader stops and the connection is closed, so a hostile peer cannot grow the
 * buffer without bound. A single reader thread delivers complete lines; the writer is synchronised so
 * concurrent sends cannot interleave.
 */
final class LineConnection {
    static final int MAX_LINE_BYTES = 64 * 1024;

    interface Sink {
        void onMessage(LineConnection connection, String line);

        void onClosed(LineConnection connection, String error);
    }

    final String id;
    private final InputStream in;
    private final OutputStream out;
    private final Closeable closeable;
    private final Sink sink;
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private Thread reader;

    LineConnection(String id, InputStream in, OutputStream out, Closeable closeable, Sink sink) {
        this.id = id;
        this.in = in;
        this.out = out;
        this.closeable = closeable;
        this.sink = sink;
    }

    void start() {
        reader = new Thread(this::readLoop, "jieqi-link-read-" + id);
        reader.setDaemon(true);
        reader.start();
    }

    private void readLoop() {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        String error = null;
        try {
            int n;
            outer:
            while ((n = in.read(chunk)) != -1) {
                for (int i = 0; i < n; i++) {
                    byte b = chunk[i];
                    if (b == '\n') {
                        String line = new String(buffer.toByteArray(), StandardCharsets.UTF_8).trim();
                        buffer.reset();
                        if (!line.isEmpty()) {
                            try {
                                sink.onMessage(this, line);
                            } catch (RuntimeException ignored) {
                                // A bad frame must never kill the reader without closing the link.
                                error = "handler_error";
                                break outer;
                            }
                        }
                    } else if (b != '\r') {
                        buffer.write(b);
                        if (buffer.size() > MAX_LINE_BYTES) {
                            error = "frame_too_large";
                            break outer;
                        }
                    }
                }
            }
        } catch (IOException e) {
            error = "io";
        }
        close();
        sink.onClosed(this, error);
    }

    void sendLine(String data) throws IOException {
        if (closed.get()) throw new IOException("closed");
        if (data == null || data.indexOf('\n') >= 0) throw new IOException("bad line");
        synchronized (out) {
            out.write(data.getBytes(StandardCharsets.UTF_8));
            out.write('\n');
            out.flush();
        }
    }

    void close() {
        if (closed.compareAndSet(false, true)) {
            try {
                closeable.close();
            } catch (IOException ignored) {
                // Closing a broken socket is allowed to fail.
            }
        }
    }

    boolean isClosed() {
        return closed.get();
    }
}
