import React from 'react';
import {Pressable, ScrollView, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {tr} from '../i18n';
import {makeStyles, useTheme} from '../theme/theme';

interface Props {
  children: React.ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Catches render errors anywhere under it so one broken screen shows a
 * recoverable card instead of ending the app. The restart button remounts
 * the whole tree from the stored navigation state.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = {error: null};

  static getDerivedStateFromError(error: Error): State {
    return {error};
  }

  componentDidCatch(error: Error) {
    // Kept for the release log; the screen itself offers recovery.
    console.warn('[ErrorBoundary]', error.message, error.stack);
  }

  private restart = () => {
    this.setState({error: null});
  };

  render() {
    const {error} = this.state;
    if (!error) {
      return this.props.children;
    }
    return <ErrorFallback error={error} onRestart={this.restart} />;
  }
}

function ErrorFallback({error, onRestart}: {error: Error; onRestart: () => void}) {
  const t = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.root, {paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24}]}>
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={[styles.title, {color: t.t1}]}>{tr('error_boundary_title')}</Text>
        <Text style={[styles.desc, {color: t.t3}]}>{tr('error_boundary_desc')}</Text>
        <Text style={[styles.detail, {color: t.t4}]} numberOfLines={4}>
          {error.message}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={onRestart}
          style={({pressed}) => [styles.button, {backgroundColor: t.green, opacity: pressed ? 0.7 : 1}]}>
          <Text style={styles.buttonText}>{tr('error_boundary_restart')}</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles(t => ({
  root: {flex: 1, backgroundColor: t.bg0},
  body: {flexGrow: 1, justifyContent: 'center', paddingHorizontal: 28},
  title: {fontSize: 20, fontWeight: '700', marginBottom: 10},
  desc: {fontSize: 14, lineHeight: 21, marginBottom: 14},
  detail: {fontSize: 12, lineHeight: 18, marginBottom: 24},
  button: {alignSelf: 'flex-start', borderRadius: 12, paddingHorizontal: 22, paddingVertical: 12},
  buttonText: {color: '#fff', fontSize: 15, fontWeight: '600'},
}));