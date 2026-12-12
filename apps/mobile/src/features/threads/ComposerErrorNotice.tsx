import { useGT } from "gt-react-native";
import { View } from "react-native";
import { Notice } from "../../components/ui/Notice";

export function ComposerErrorNotice(props: {
  readonly message: string;
  readonly stage?: string | null;
  readonly reason?: string | null;
  readonly recovery?: string | null;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const message = [
    props.message,
    ...(props.stage === undefined
      ? []
      : [gt`Failure stage: ${{ stage: props.stage ?? "unknown" }}.`]),
    ...(props.reason ? [gt`Reason: ${{ reason: props.reason }}.`] : []),
    ...(props.recovery ? [props.recovery] : []),
  ].join("\n");
  return (
    <View className="px-4 pb-3">
      <Notice
        message={message}
        icon="exclamationmark.circle"
        iconTone="danger"
        floating
        onDismiss={props.onDismiss}
        dismissLabel={gt`Dismiss error`}
      />
    </View>
  );
}
