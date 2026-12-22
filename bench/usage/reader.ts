import {scan} from './baseline';

self.onmessage = ({data:[file,from,end]}) => {
	self.postMessage(scan(file,from,end));
};
