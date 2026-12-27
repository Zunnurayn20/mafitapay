package ng.mafitapay.app;

import android.util.Log;

import androidx.annotation.NonNull;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.NoCredentialException;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

@CapacitorPlugin(name = "NativeGoogleAuth")
public class NativeGoogleAuthPlugin extends Plugin {
    private static final String TAG = "NativeGoogleAuth";

    @PluginMethod
    public void signIn(PluginCall call) {
        String clientId = call.getString("clientId", "").trim();
        String nonce = call.getString("nonce", "").trim();
        if (clientId.isEmpty() || !clientId.endsWith(".apps.googleusercontent.com")) {
            call.reject("Google sign-in is not configured for this app.");
            return;
        }
        if (nonce.isEmpty() || nonce.length() > 128) {
            call.reject("Google sign-in could not be started. Please try again.");
            return;
        }

        GetSignInWithGoogleOption googleSignInOption = new GetSignInWithGoogleOption.Builder(clientId)
            .setNonce(nonce)
            .build();
        GetCredentialRequest request = new GetCredentialRequest.Builder()
            .addCredentialOption(googleSignInOption)
            .build();
        CredentialManager credentialManager = CredentialManager.create(getContext());

        credentialManager.getCredentialAsync(
            getActivity(),
            request,
            null,
            ContextCompat.getMainExecutor(getContext()),
            new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override
                public void onResult(@NonNull GetCredentialResponse response) {
                    Credential credential = response.getCredential();
                    if (!(credential instanceof CustomCredential)
                        || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) {
                        call.reject("Google did not return a supported sign-in credential.");
                        return;
                    }
                    try {
                        GoogleIdTokenCredential googleCredential = GoogleIdTokenCredential.createFrom(
                            ((CustomCredential) credential).getData()
                        );
                        JSObject result = new JSObject();
                        result.put("idToken", googleCredential.getIdToken());
                        result.put("email", googleCredential.getId());
                        result.put("name", googleCredential.getDisplayName());
                        call.resolve(result);
                    } catch (RuntimeException exception) {
                        call.reject("Google returned an invalid sign-in response.");
                    }
                }

                @Override
                public void onError(@NonNull GetCredentialException exception) {
                    String type = exception.getType();
                    if (exception instanceof GetCredentialCancellationException) {
                        call.reject("Google sign-in was cancelled. Please try again.");
                        return;
                    }
                    if (exception instanceof NoCredentialException) {
                        call.reject("Google could not find an account eligible to sign in to MafitaPay. Try again or use email sign-in.");
                        return;
                    }
                    Log.e(TAG, "Credential Manager sign-in failed (" + type + ")", exception);
                    call.reject("Google sign-in could not be completed. Please check the Android Google sign-in setup and try again.", type, exception);
                }
            }
        );
    }
}
