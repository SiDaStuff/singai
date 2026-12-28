import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.util.HexFormat;
import java.util.Properties;

/** JDK 17 source-file launcher. Only fixed exit codes cross the process boundary. */
class AndroidSigningCheck {
    private static String value(String raw, boolean legacy) throws Exception {
        if (!legacy) return raw;
        // Match the original UTF-8 file read via Properties.load(InputStream).
        // Parse fields individually so one value cannot redefine another.
        var props = new Properties();
        props.load(new ByteArrayInputStream(("value=" + raw + "\n").getBytes(StandardCharsets.UTF_8)));
        return props.getProperty("value");
    }

    public static void main(String[] args) {
        int stage = 10;
        try {
            boolean legacy = args[1].equals("properties");
            String key = System.getenv("ANDROID_KEY_PASSWORD");
            String store = System.getenv("ANDROID_KEYSTORE_PASSWORD");
            var password = value(store == null || store.isEmpty() ? key : store, legacy);
            var alias = value(System.getenv("ANDROID_KEY_ALIAS"), legacy);
            var keyPassword = value(key, legacy);
            if (password.isEmpty() || alias.isEmpty() || keyPassword.isEmpty()) System.exit(stage);

            stage = 11;
            var keys = KeyStore.getInstance(new File(args[0]), password.toCharArray());
            stage = 12;
            if (!keys.isKeyEntry(alias) || keys.getCertificate(alias) == null) System.exit(stage);
            stage = 13;
            if (!(keys.getKey(alias, keyPassword.toCharArray()) instanceof PrivateKey)) System.exit(stage);
            stage = 14;
            String expected = System.getenv("ANDROID_RELEASE_CERT_SHA256");
            if (expected != null && !expected.isEmpty()) {
                var digest = MessageDigest.getInstance("SHA-256").digest(keys.getCertificate(alias).getEncoded());
                if (!HexFormat.of().formatHex(digest).equalsIgnoreCase(expected)) System.exit(stage);
            }
        } catch (Exception failure) {
            System.exit(stage);
        }
    }
}
