package com.jieqi.link;

import android.Manifest;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaInterface;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.CordovaWebView;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * JieQi's local-network transport: TCP + UDP discovery on Wi-Fi, and Bluetooth Classic RFCOMM for
 * already-paired devices. It moves whole text lines only; the game protocol lives in the web bundle.
 *
 * Host listeners and client links share one event channel (`watch`):
 *   {event:'peer', id}            a host accepted a raw connection (one per joiner)
 *   {event:'message', id, data}   one complete line from that connection
 *   {event:'closed', id, error?}  that connection ended (the listener keeps listening)
 *
 * Connections are addressed by id, so a second would-be guest is refused by the web layer with a
 * proper protocol message instead of being dropped silently at the socket level.
 */
public class JieqiLinkPlugin extends CordovaPlugin {
    private static final String TAG = "JieQiLink";
    private static final int DEFAULT_TCP_PORT = 44721;
    private static final int DISCOVERY_PORT = 44722;
    private static final String SERVICE_NAME = "JieQi";
    /** Fixed RFCOMM service UUID — every JieQi version that speaks this protocol uses the same one. */
    private static final UUID SERVICE_UUID = UUID.fromString("7b1f6c4a-3d2e-4f5a-9c8b-1a2b3c4d5e6f");
    private static final int REQ_PERMISSIONS = 4201;
    private static final int REQ_ENABLE_BT = 4202;
    private static final int REQ_DISCOVERABLE = 4203;
    private static final int DISCOVERY_PROBE_MS = 1500;
    /** Per-attempt RFCOMM connect deadline: the platform API has no timeout of its own. */
    private static final int BT_CONNECT_TIMEOUT_MS = 8000;
    /**
     * Host listen attempts. `listenUsingRfcommWithServiceRecord` surfaces transient stack errors as
     * `IOException("Error: <errno>")` (typically -1) when Bluetooth was just switched on, the
     * previous room socket is still being torn down, or the radio is momentarily busy. Retrying with
     * a short backoff lets the room come up instead of failing straight to the lobby error.
     */
    private static final int BT_LISTEN_ATTEMPTS = 6;
    private static final long[] BT_LISTEN_BACKOFF_MS = { 250, 400, 700, 1100, 1500 };

    private CallbackContext watchContext;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ConcurrentHashMap<String, LineConnection> connections = new ConcurrentHashMap<String, LineConnection>();
    private final AtomicInteger peerSeq = new AtomicInteger(0);
    private ExecutorService workers;
    /** Id of the most recent outgoing (client) connection; each one gets a unique id. */
    private volatile String activeClientId;

    private volatile ServerSocket lanServer;
    private volatile DatagramSocket discoveryResponder;
    private volatile BluetoothServerSocket btServer;
    /** True while the current BluetoothServerSocket should keep accepting guests. */
    private volatile boolean btListening = false;
    /** Bumped by every stop, so an accept loop that was replaced or cancelled exits on its own. */
    private volatile int btGeneration = 0;
    private volatile int lanPort = DEFAULT_TCP_PORT;
    private volatile String roomMode = "standard";

    private CallbackContext pendingPermissionCallback;
    private CallbackContext pendingEnableCallback;
    private CallbackContext pendingDiscoverableCallback;

    private final LineConnection.Sink sink = new LineConnection.Sink() {
        @Override
        public void onMessage(LineConnection connection, String line) {
            JSONObject extra = new JSONObject();
            try {
                extra.put("data", line);
            } catch (JSONException ignored) {
            }
            emitEvent("message", connection.id, extra);
        }

        @Override
        public void onClosed(LineConnection connection, String error) {
            connections.remove(connection.id, connection);
            if (connection.id.equals(activeClientId)) activeClientId = null;
            JSONObject extra = new JSONObject();
            if (error != null) {
                try {
                    extra.put("error", error);
                } catch (JSONException ignored) {
                }
            }
            emitEvent("closed", connection.id, extra);
        }
    };

    @Override
    public void initialize(CordovaInterface cordova, CordovaWebView webView) {
        super.initialize(cordova, webView);
        workers = Executors.newCachedThreadPool();
    }

    @Override
    public void onDestroy() {
        shutdown();
        super.onDestroy();
    }

    @Override
    public void onReset() {
        stopAll();
    }

    private void shutdown() {
        stopAll();
        if (workers != null) workers.shutdownNow();
        watchContext = null;
    }

    @Override
    public boolean execute(String action, JSONArray args, final CallbackContext callbackContext) {
        final JSONObject options = args.optJSONObject(0) != null ? args.optJSONObject(0) : new JSONObject();
        try {
            switch (action) {
                case "watch":
                    registerWatch(callbackContext);
                    return true;
                case "startLanHost":
                    startLanHost(options, callbackContext);
                    return true;
                case "discoverLan":
                    discoverLan(options, callbackContext);
                    return true;
                case "joinLan":
                    joinLan(options, callbackContext);
                    return true;
                case "send":
                    sendLine(options, callbackContext);
                    return true;
                case "dropPeer":
                    dropPeer(options, callbackContext);
                    return true;
                case "stop":
                    stopAll();
                    callbackContext.success();
                    return true;
                case "btStatus":
                    callbackContext.success(btStatusJson());
                    return true;
                case "btRequestPermissions":
                    requestBtPermissions(callbackContext);
                    return true;
                case "btRequestEnable":
                    requestBtEnable(callbackContext);
                    return true;
                case "btRequestDiscoverable":
                    requestDiscoverable(options, callbackContext);
                    return true;
                case "btOpenSettings":
                    openBluetoothSettings(callbackContext);
                    return true;
                case "startBtHost":
                    startBtHost(callbackContext);
                    return true;
                case "joinBt":
                    joinBt(options, callbackContext);
                    return true;
                default:
                    callbackContext.error(errorJson("E_UNKNOWN", "unknown action: " + action));
                    return false;
            }
        } catch (Exception e) {
            callbackContext.error(errorJson("E_UNKNOWN", String.valueOf(e.getMessage())));
            return true;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Event channel
    // ---------------------------------------------------------------------------------------------

    private void registerWatch(CallbackContext callbackContext) {
        watchContext = callbackContext;
        PluginResult pending = new PluginResult(PluginResult.Status.NO_RESULT);
        pending.setKeepCallback(true);
        callbackContext.sendPluginResult(pending);
    }

    private void emitEvent(String type, String id, JSONObject extra) {
        final CallbackContext ctx = watchContext;
        if (ctx == null) return;
        JSONObject event = new JSONObject();
        try {
            event.put("event", type);
            if (id != null) event.put("id", id);
            if (extra != null) {
                java.util.Iterator<String> keys = extra.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    event.put(key, extra.opt(key));
                }
            }
        } catch (JSONException ignored) {
        }
        main.post(new Runnable() {
            @Override
            public void run() {
                if (watchContext != ctx) return;
                PluginResult result = new PluginResult(PluginResult.Status.OK, event);
                result.setKeepCallback(true);
                ctx.sendPluginResult(result);
            }
        });
    }

    private static JSONObject errorJson(String code, String message) {
        JSONObject out = new JSONObject();
        try {
            out.put("code", code);
            out.put("message", message == null ? code : message);
        } catch (JSONException ignored) {
        }
        return out;
    }

    // ---------------------------------------------------------------------------------------------
    // Connection registry
    // ---------------------------------------------------------------------------------------------

    private void registerConnection(String prefix, InputStream in, OutputStream out, Closeable closeable,
            boolean announcePeer) throws IOException {
        String id = prefix + "-" + peerSeq.incrementAndGet();
        LineConnection connection = new LineConnection(id, in, out, closeable, sink);
        connections.put(id, connection);
        if (announcePeer) emitEvent("peer", id, null);
        connection.start();
    }

    /**
     * Registers an outgoing connection under a unique id and returns it. Unique ids matter: the web
     * layer addresses connections by id, and a reused id let a delayed "closed" event from an old
     * attempt kill the next connection the moment it was created.
     */
    private synchronized String registerClientConnection(InputStream in, OutputStream out,
            Closeable closeable) throws IOException {
        if (activeClientId != null) {
            LineConnection previous = connections.remove(activeClientId);
            if (previous != null) previous.close();
        }
        String id = "client-" + peerSeq.incrementAndGet();
        LineConnection connection = new LineConnection(id, in, out, closeable, sink);
        connections.put(id, connection);
        activeClientId = id;
        connection.start();
        return id;
    }

    private void sendLine(JSONObject options, CallbackContext callbackContext) {
        String id = options.optString("id", "");
        String data = options.optString("data", "");
        LineConnection connection = id.isEmpty() ? null : connections.get(id);
        if (connection == null) {
            callbackContext.error(errorJson("E_CLOSED", "connection is not open"));
            return;
        }
        try {
            connection.sendLine(data);
            callbackContext.success();
        } catch (IOException e) {
            callbackContext.error(errorJson("E_IO", String.valueOf(e.getMessage())));
        }
    }

    private void dropPeer(JSONObject options, CallbackContext callbackContext) {
        String id = options.optString("id", "");
        LineConnection connection = connections.remove(id);
        if (connection != null) connection.close();
        callbackContext.success();
    }

    // ---------------------------------------------------------------------------------------------
    // LAN (TCP host/join + UDP discovery)
    // ---------------------------------------------------------------------------------------------

    private void startLanHost(final JSONObject options, final CallbackContext callbackContext) {
        stopLan();
        roomMode = options.optString("mode", "standard");
        final int wantedPort = options.optInt("port", DEFAULT_TCP_PORT);
        workers.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ServerSocket server = bindServer(wantedPort);
                    lanServer = server;
                    lanPort = server.getLocalPort();
                    startDiscoveryResponder();
                    startLanAcceptLoop(server);
                    JSONObject result = new JSONObject();
                    result.put("port", lanPort);
                    result.put("endpoints", localEndpoints(lanPort));
                    callbackContext.success(result);
                } catch (Exception e) {
                    callbackContext.error(errorJson("E_BIND", String.valueOf(e.getMessage())));
                }
            }
        });
    }

    private ServerSocket bindServer(int wantedPort) throws IOException {
        ServerSocket server = new ServerSocket();
        server.setReuseAddress(true);
        try {
            server.bind(new InetSocketAddress(wantedPort), 8);
            return server;
        } catch (IOException first) {
            try {
                server.close();
            } catch (IOException ignored) {
            }
            if (wantedPort == 0) throw first;
        }
        ServerSocket fallback = new ServerSocket();
        fallback.setReuseAddress(true);
        fallback.bind(new InetSocketAddress(0), 8);
        return fallback;
    }

    private void startLanAcceptLoop(final ServerSocket server) {
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                while (!server.isClosed()) {
                    try {
                        Socket socket = server.accept();
                        socket.setTcpNoDelay(true);
                        registerConnection("peer", socket.getInputStream(), socket.getOutputStream(), socket, true);
                    } catch (IOException e) {
                        if (server.isClosed()) break;
                    }
                }
            }
        }, "jieqi-link-lan-accept");
        thread.setDaemon(true);
        thread.start();
    }

    private void joinLan(final JSONObject options, final CallbackContext callbackContext) {
        final String host = options.optString("host", "");
        final int port = options.optInt("port", DEFAULT_TCP_PORT);
        final int timeoutMs = Math.max(1000, Math.min(15000, options.optInt("timeoutMs", 8000)));
        if (host.isEmpty() || port < 1 || port > 65535) {
            callbackContext.error(errorJson("E_BAD_INPUT", "bad host or port"));
            return;
        }
        workers.execute(new Runnable() {
            @Override
            public void run() {
                Socket socket = new Socket();
                try {
                    socket.connect(new InetSocketAddress(host, port), timeoutMs);
                    socket.setTcpNoDelay(true);
                    String id = registerClientConnection(socket.getInputStream(), socket.getOutputStream(), socket);
                    callbackContext.success(resultOf("id", id));
                } catch (Exception e) {
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                    }
                    callbackContext.error(errorJson("E_CONNECT", String.valueOf(e.getMessage())));
                }
            }
        });
    }

    private void startDiscoveryResponder() {
        try {
            final DatagramSocket socket = new DatagramSocket(null);
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress(DISCOVERY_PORT));
            discoveryResponder = socket;
            Thread thread = new Thread(new Runnable() {
                @Override
                public void run() {
                    byte[] buffer = new byte[1024];
                    while (!socket.isClosed()) {
                        try {
                            DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                            socket.receive(packet);
                            String text = new String(packet.getData(), 0, packet.getLength(),
                                    StandardCharsets.UTF_8).trim();
                            JSONObject request = new JSONObject(text);
                            if (!"jieqi".equals(request.optString("app"))
                                    || request.optInt("proto") != 1
                                    || request.optInt("probe") != 1) {
                                continue;
                            }
                            JSONObject reply = new JSONObject();
                            reply.put("app", "jieqi");
                            reply.put("proto", 1);
                            reply.put("port", lanPort);
                            reply.put("mode", roomMode);
                            reply.put("name", "揭棋房间");
                            byte[] data = reply.toString().getBytes(StandardCharsets.UTF_8);
                            socket.send(new DatagramPacket(data, data.length, packet.getAddress(), packet.getPort()));
                        } catch (SocketTimeoutException ignored) {
                        } catch (Exception e) {
                            if (socket.isClosed()) break;
                        }
                    }
                }
            }, "jieqi-link-discovery");
            thread.setDaemon(true);
            thread.start();
        } catch (Exception e) {
            // Another responder may already own the port; manual IP entry still works.
            discoveryResponder = null;
        }
    }

    private void discoverLan(final JSONObject options, final CallbackContext callbackContext) {
        final int timeoutMs = Math.max(300, Math.min(5000, options.optInt("timeoutMs", DISCOVERY_PROBE_MS)));
        workers.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    callbackContext.success(discoverRooms(timeoutMs));
                } catch (Exception e) {
                    callbackContext.error(errorJson("E_DISCOVERY", String.valueOf(e.getMessage())));
                }
            }
        });
    }

    private JSONObject discoverRooms(int timeoutMs) throws IOException, JSONException {
        DatagramSocket socket = new DatagramSocket();
        try {
            socket.setBroadcast(true);
            byte[] probe = "{\"app\":\"jieqi\",\"proto\":1,\"probe\":1}".getBytes(StandardCharsets.UTF_8);
            for (InetAddress address : broadcastAddresses()) {
                try {
                    socket.send(new DatagramPacket(probe, probe.length, address, DISCOVERY_PORT));
                } catch (IOException ignored) {
                }
            }
            socket.setSoTimeout(150);
            long deadline = System.currentTimeMillis() + timeoutMs;
            Map<String, JSONObject> found = new LinkedHashMap<String, JSONObject>();
            byte[] buffer = new byte[1024];
            while (System.currentTimeMillis() < deadline) {
                DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                try {
                    socket.receive(packet);
                } catch (SocketTimeoutException te) {
                    continue;
                }
                String text = new String(packet.getData(), 0, packet.getLength(), StandardCharsets.UTF_8).trim();
                try {
                    JSONObject payload = new JSONObject(text);
                    if (!"jieqi".equals(payload.optString("app")) || payload.optInt("proto") != 1) continue;
                    if (payload.optInt("probe") == 1) continue;
                    JSONObject entry = new JSONObject();
                    String host = packet.getAddress().getHostAddress();
                    entry.put("host", host);
                    entry.put("payload", payload);
                    found.put(host + ":" + payload.optInt("port"), entry);
                } catch (JSONException ignored) {
                }
            }
            JSONArray rooms = new JSONArray();
            for (JSONObject entry : found.values()) rooms.put(entry);
            JSONObject out = new JSONObject();
            out.put("rooms", rooms);
            return out;
        } finally {
            socket.close();
        }
    }

    private List<InetAddress> broadcastAddresses() {
        LinkedHashSet<InetAddress> addresses = new LinkedHashSet<InetAddress>();
        try {
            addresses.add(InetAddress.getByName("255.255.255.255"));
        } catch (Exception ignored) {
        }
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces != null) {
                for (NetworkInterface nif : Collections.list(interfaces)) {
                    if (!nif.isUp() || nif.isLoopback()) continue;
                    for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                        InetAddress broadcast = ia.getBroadcast();
                        if (broadcast != null) addresses.add(broadcast);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return new ArrayList<InetAddress>(addresses);
    }

    private JSONArray localEndpoints(int port) {
        JSONArray out = new JSONArray();
        LinkedHashSet<String> seen = new LinkedHashSet<String>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces != null) {
                for (NetworkInterface nif : Collections.list(interfaces)) {
                    if (!nif.isUp() || nif.isLoopback()) continue;
                    for (InetAddress address : Collections.list(nif.getInetAddresses())) {
                        if (!(address instanceof Inet4Address) || address.isLoopbackAddress()) continue;
                        if (address.isLinkLocalAddress()) continue;
                        seen.add(address.getHostAddress() + ":" + port);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        for (String endpoint : seen) out.put(endpoint);
        if (out.length() == 0) out.put("127.0.0.1:" + port);
        return out;
    }

    // ---------------------------------------------------------------------------------------------
    // Bluetooth Classic (RFCOMM)
    // ---------------------------------------------------------------------------------------------

    private BluetoothAdapter bluetoothAdapter() {
        BluetoothManager manager = (BluetoothManager) cordova.getContext()
                .getSystemService(Context.BLUETOOTH_SERVICE);
        return manager == null ? null : manager.getAdapter();
    }

    private boolean hasBtConnect() {
        if (Build.VERSION.SDK_INT < 31) return true;
        return cordova.getContext().checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasBtAdvertise() {
        if (Build.VERSION.SDK_INT < 31) return true;
        return cordova.getContext().checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private JSONObject btStatusJson() {
        JSONObject out = new JSONObject();
        JSONArray devices = new JSONArray();
        try {
            BluetoothAdapter adapter = bluetoothAdapter();
            boolean available = adapter != null;
            boolean granted = hasBtConnect() && hasBtAdvertise();
            boolean enabled = available && hasBtConnect() && adapter.isEnabled();
            out.put("available", available);
            out.put("enabled", enabled);
            out.put("permission", granted ? "granted" : "missing");
            if (available && enabled && hasBtConnect()) {
                try {
                    for (BluetoothDevice device : adapter.getBondedDevices()) {
                        JSONObject item = new JSONObject();
                        String name = device.getName();
                        item.put("name", name == null || name.isEmpty() ? device.getAddress() : name);
                        item.put("address", device.getAddress());
                        devices.put(item);
                    }
                } catch (SecurityException se) {
                    out.put("permission", "missing");
                }
            }
            out.put("devices", devices);
        } catch (Exception e) {
            try {
                out.put("available", false);
                out.put("enabled", false);
                out.put("permission", "missing");
                out.put("devices", devices);
            } catch (JSONException ignored) {
            }
        }
        return out;
    }

    private void requestBtPermissions(final CallbackContext callbackContext) {
        if (Build.VERSION.SDK_INT < 31) {
            callbackContext.success(resultOf("granted", true));
            return;
        }
        List<String> missing = new ArrayList<String>();
        if (!hasBtConnect()) missing.add(Manifest.permission.BLUETOOTH_CONNECT);
        if (!hasBtAdvertise()) missing.add(Manifest.permission.BLUETOOTH_ADVERTISE);
        if (missing.isEmpty()) {
            callbackContext.success(resultOf("granted", true));
            return;
        }
        pendingPermissionCallback = callbackContext;
        cordova.requestPermissions(this, REQ_PERMISSIONS, missing.toArray(new String[0]));
    }

    @Override
    public void onRequestPermissionResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != REQ_PERMISSIONS) return;
        CallbackContext callback = pendingPermissionCallback;
        pendingPermissionCallback = null;
        if (callback == null) return;
        callback.success(resultOf("granted", hasBtConnect() && hasBtAdvertise()));
    }

    private static JSONObject resultOf(String key, Object value) {
        JSONObject out = new JSONObject();
        try {
            out.put(key, value);
        } catch (JSONException ignored) {
        }
        return out;
    }

    private void requestBtEnable(CallbackContext callbackContext) {
        BluetoothAdapter adapter = bluetoothAdapter();
        if (adapter == null) {
            callbackContext.error(errorJson("E_BT_UNAVAILABLE", "this device has no Bluetooth adapter"));
            return;
        }
        if (!hasBtConnect()) {
            callbackContext.error(errorJson("E_BT_PERM", "BLUETOOTH_CONNECT was not granted"));
            return;
        }
        if (adapter.isEnabled()) {
            callbackContext.success(resultOf("enabled", true));
            return;
        }
        pendingEnableCallback = callbackContext;
        Intent intent = new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE);
        cordova.startActivityForResult(this, intent, REQ_ENABLE_BT);
    }

    private void requestDiscoverable(JSONObject options, CallbackContext callbackContext) {
        BluetoothAdapter adapter = bluetoothAdapter();
        if (adapter == null) {
            callbackContext.error(errorJson("E_BT_UNAVAILABLE", "this device has no Bluetooth adapter"));
            return;
        }
        if (!hasBtConnect() || !hasBtAdvertise()) {
            callbackContext.error(errorJson("E_BT_PERM", "nearby-device permissions were not granted"));
            return;
        }
        int seconds = Math.max(1, Math.min(3600, options.optInt("seconds", 300)));
        pendingDiscoverableCallback = callbackContext;
        Intent intent = new Intent(BluetoothAdapter.ACTION_REQUEST_DISCOVERABLE);
        intent.putExtra(BluetoothAdapter.EXTRA_DISCOVERABLE_DURATION, seconds);
        cordova.startActivityForResult(this, intent, REQ_DISCOVERABLE);
    }

    private void openBluetoothSettings(CallbackContext callbackContext) {
        try {
            Intent intent = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
            cordova.getActivity().startActivity(intent);
            callbackContext.success();
        } catch (Exception e) {
            callbackContext.error(errorJson("E_BT_UNAVAILABLE", String.valueOf(e.getMessage())));
        }
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent intent) {
        if (requestCode == REQ_ENABLE_BT) {
            CallbackContext callback = pendingEnableCallback;
            pendingEnableCallback = null;
            if (callback != null) {
                BluetoothAdapter adapter = bluetoothAdapter();
                boolean enabled = resultCode == Activity.RESULT_OK || (adapter != null && hasBtConnect() && adapter.isEnabled());
                callback.success(resultOf("enabled", enabled));
            }
            return;
        }
        if (requestCode == REQ_DISCOVERABLE) {
            CallbackContext callback = pendingDiscoverableCallback;
            pendingDiscoverableCallback = null;
            if (callback != null) {
                callback.success(resultOf("seconds", Math.max(0, resultCode)));
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, intent);
    }

    private void startBtHost(final CallbackContext callbackContext) {
        final BluetoothAdapter adapter = bluetoothAdapter();
        if (adapter == null) {
            callbackContext.error(errorJson("E_BT_UNAVAILABLE", "this device has no Bluetooth adapter"));
            return;
        }
        if (!hasBtConnect()) {
            callbackContext.error(errorJson("E_BT_PERM", "BLUETOOTH_CONNECT was not granted"));
            return;
        }
        if (!adapter.isEnabled()) {
            callbackContext.error(errorJson("E_BT_OFF", "Bluetooth is off"));
            return;
        }
        stopBluetoothServer();
        final int generation = btGeneration;
        workers.execute(new Runnable() {
            @Override
            public void run() {
                BluetoothServerSocket server = null;
                String lastError = "listen failed";
                for (int attempt = 0; attempt < BT_LISTEN_ATTEMPTS && server == null; attempt++) {
                    if (generation != btGeneration) return; // the room was cancelled
                    try {
                        if (!adapter.isEnabled()) {
                            callbackContext.error(errorJson("E_BT_OFF", "Bluetooth was turned off"));
                            return;
                        }
                        // Even attempts use the authenticated socket; odd ones the insecure variant.
                        // Some ROMs refuse one of them while the other binds fine, and the guest side
                        // already retries both connect variants plus an SDP-free RFCOMM fallback.
                        server = (attempt % 2 == 0)
                                ? adapter.listenUsingRfcommWithServiceRecord(SERVICE_NAME, SERVICE_UUID)
                                : adapter.listenUsingInsecureRfcommWithServiceRecord(
                                        SERVICE_NAME, SERVICE_UUID);
                    } catch (SecurityException se) {
                        callbackContext.error(errorJson("E_BT_PERM",
                                "listenUsingRfcommWithServiceRecord: " + safeMessage(se)));
                        return;
                    } catch (Exception e) {
                        lastError = e.getClass().getSimpleName() + ": " + safeMessage(e);
                        Log.w(TAG, "startBtHost listen attempt " + (attempt + 1) + "/"
                                + BT_LISTEN_ATTEMPTS + " failed: " + lastError);
                        if (attempt + 1 >= BT_LISTEN_ATTEMPTS) break;
                        try {
                            Thread.sleep(
                                    BT_LISTEN_BACKOFF_MS[Math.min(attempt, BT_LISTEN_BACKOFF_MS.length - 1)]);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                    }
                }
                if (server == null) {
                    if (generation != btGeneration) return;
                    callbackContext.error(errorJson("E_BT_HOST", lastError));
                    return;
                }
                synchronized (JieqiLinkPlugin.this) {
                    if (generation != btGeneration) {
                        // The room was cancelled while the socket was being created.
                        isClosedQuietly(server);
                        return;
                    }
                    btServer = server;
                    btListening = true;
                }
                callbackContext.success();
                while (btListening && generation == btGeneration) {
                    BluetoothSocket socket;
                    try {
                        socket = server.accept();
                    } catch (Exception e) {
                        if (!btListening || generation != btGeneration) break;
                        // A single failed accept (transient radio error, aborted handshake) must not
                        // tear down the SDP record: the room is still waiting for another guest.
                        try {
                            Thread.sleep(150);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            break;
                        }
                        continue;
                    }
                    if (socket == null) continue;
                    try {
                        registerConnection("peer", socket.getInputStream(), socket.getOutputStream(), socket, true);
                    } catch (Exception e) {
                        try {
                            socket.close();
                        } catch (IOException ignored) {
                        }
                    }
                }
                synchronized (JieqiLinkPlugin.this) {
                    if (btServer == server) {
                        btServer = null;
                        btListening = false;
                    }
                }
                isClosedQuietly(server);
            }
        });
    }

    private static String safeMessage(Throwable error) {
        String message = error.getMessage();
        return message == null || message.isEmpty()
                ? error.getClass().getSimpleName()
                : message;
    }

    private void joinBt(final JSONObject options, final CallbackContext callbackContext) {
        final BluetoothAdapter adapter = bluetoothAdapter();
        final String address = options.optString("address", "");
        if (adapter == null) {
            callbackContext.error(errorJson("E_BT_UNAVAILABLE", "this device has no Bluetooth adapter"));
            return;
        }
        if (!hasBtConnect()) {
            callbackContext.error(errorJson("E_BT_PERM", "BLUETOOTH_CONNECT was not granted"));
            return;
        }
        if (!adapter.isEnabled()) {
            callbackContext.error(errorJson("E_BT_OFF", "Bluetooth is off"));
            return;
        }
        if (address.isEmpty()) {
            callbackContext.error(errorJson("E_BAD_INPUT", "missing device address"));
            return;
        }
        workers.execute(new Runnable() {
            @Override
            public void run() {
                BluetoothDevice device;
                try {
                    device = adapter.getRemoteDevice(address);
                } catch (Exception e) {
                    callbackContext.error(errorJson("E_BAD_INPUT", "invalid device address"));
                    return;
                }
                try {
                    if (device.getBondState() != BluetoothDevice.BOND_BONDED) {
                        callbackContext.error(errorJson("E_BT_NOT_PAIRED",
                                "device is not paired — pair it in system Bluetooth settings first"));
                        return;
                    }
                } catch (SecurityException se) {
                    callbackContext.error(errorJson("E_BT_PERM", "BLUETOOTH_CONNECT was not granted"));
                    return;
                }
                String lastError = "connect failed";
                // Attempt 1: secure RFCOMM + SDP (the standard path). Attempt 2: insecure RFCOMM +
                // SDP, for ROMs that reject the authenticated variant between two bonded phones.
                for (int attempt = 0; attempt < 2; attempt++) {
                    BluetoothSocket socket = null;
                    try {
                        try {
                            adapter.cancelDiscovery();
                        } catch (SecurityException ignored) {
                        }
                        socket = attempt == 0
                                ? device.createRfcommSocketToServiceRecord(SERVICE_UUID)
                                : device.createInsecureRfcommSocketToServiceRecord(SERVICE_UUID);
                        connectWithTimeout(socket, BT_CONNECT_TIMEOUT_MS);
                        String id = registerClientConnection(socket.getInputStream(), socket.getOutputStream(), socket);
                        callbackContext.success(resultOf("id", id));
                        return;
                    } catch (Exception e) {
                        lastError = String.valueOf(e.getMessage());
                        try {
                            if (socket != null) socket.close();
                        } catch (IOException ignored) {
                        }
                    }
                }
                // Attempt 3: some phones fail the SDP lookup outright ("read failed, socket might
                // closed or timeout"). RFCOMM channel 1 is the legacy fallback those ROMs need.
                BluetoothSocket socket = null;
                try {
                    Method create = device.getClass().getMethod("createRfcommSocket", int.class);
                    socket = (BluetoothSocket) create.invoke(device, 1);
                    connectWithTimeout(socket, BT_CONNECT_TIMEOUT_MS);
                    String id = registerClientConnection(socket.getInputStream(), socket.getOutputStream(), socket);
                    callbackContext.success(resultOf("id", id));
                } catch (Exception e) {
                    lastError = String.valueOf(e.getMessage());
                    try {
                        if (socket != null) socket.close();
                    } catch (IOException ignored) {
                    }
                    callbackContext.error(errorJson("E_CONNECT", lastError));
                }
            }
        });
    }

    /**
     * Runs {@link BluetoothSocket#connect()} on a helper thread with a deadline. The platform API has
     * no connect timeout and can otherwise block the worker (and the lobby button) for a long time;
     * on timeout the socket is closed so the caller can move on to the next fallback.
     */
    private static void connectWithTimeout(final BluetoothSocket socket, int timeoutMs) throws IOException {
        final AtomicReference<Exception> failure = new AtomicReference<Exception>();
        Thread starter = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    socket.connect();
                } catch (Exception e) {
                    failure.set(e);
                }
            }
        }, "jieqi-bt-connect");
        starter.setDaemon(true);
        starter.start();
        try {
            starter.join(timeoutMs);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted while connecting");
        }
        if (starter.isAlive()) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
            throw new IOException("connect timeout");
        }
        Exception e = failure.get();
        if (e != null) {
            if (e instanceof IOException) throw (IOException) e;
            throw new IOException(String.valueOf(e.getMessage()));
        }
    }

    private static boolean isClosedQuietly(BluetoothServerSocket socket) {
        try {
            socket.close();
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Teardown
    // ---------------------------------------------------------------------------------------------

    private void stopLan() {
        ServerSocket server = lanServer;
        lanServer = null;
        if (server != null) {
            try {
                server.close();
            } catch (IOException ignored) {
            }
        }
        DatagramSocket responder = discoveryResponder;
        discoveryResponder = null;
        if (responder != null) responder.close();
    }

    private void stopBluetoothServer() {
        BluetoothServerSocket server;
        synchronized (this) {
            btListening = false;
            btGeneration++;
            server = btServer;
            btServer = null;
        }
        if (server != null) {
            try {
                server.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void stopAll() {
        stopLan();
        stopBluetoothServer();
        for (LineConnection connection : new ArrayList<LineConnection>(connections.values())) {
            connection.close();
        }
        connections.clear();
    }
}
