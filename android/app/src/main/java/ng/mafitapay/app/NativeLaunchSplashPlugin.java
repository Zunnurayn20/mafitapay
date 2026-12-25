package ng.mafitapay.app;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NativeLaunchSplash")
public class NativeLaunchSplashPlugin extends Plugin {
    @PluginMethod
    public void hide(PluginCall call) {
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).hideNativeLaunchSplash();
        }
        call.resolve();
    }

    @PluginMethod
    public void mark(PluginCall call) {
        String stage = call.getString("stage", "unknown");
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).logNativeStartupStage(stage);
        }
        call.resolve();
    }
}
